
const EVENT_ID = "1cGwZdN5jHC5c7iqC5axkd";
const SITE_ORIGIN = "https://dlleb.github.io";
const CACHE_SECONDS = 5;

const LABELS = {
    PENDING_APPROVAL: "pending approval",
    WAITLISTED: "waitlisted"
};

// JSON response
function json(data, status = 200, cache = "no-store") {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": SITE_ORIGIN,
            "Cache-Control": cache,
            "X-Content-Type-Options": "nosniff"
        }
    });
}

// Retrieve and anonymize the waitlist
async function readRegister(env) {
    if (!env.CAL_API_KEY) {
        throw new Error("Missing secret");
    }

    const encoder = new TextEncoder();

    const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(env.CAL_API_KEY),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );

    const rows = new Map();
    const seen = new Set();
    let cursor;

    for (let page = 0; page < 20; page++) {
        const url = new URL(
            `https://api.cal.com/v2/events/${EVENT_ID}/bookings`
        );

        url.searchParams.set(
            "status",
            "PENDING_APPROVAL,WAITLISTED"
        );

        url.searchParams.set("limit", "250");

        if (cursor) {
            url.searchParams.set("cursor", cursor);
        }

        const response = await fetch(url, {
            headers: {
                Authorization: `Bearer ${env.CAL_API_KEY}`,
                Accept: "application/json"
            },
            redirect: "manual"
        });

        if (!response.ok) {
            console.warn("Cal.com HTTP status:", response.status);
            throw new Error("Cal API error");
        }

        const result = await response.json();

        if (
            result.status !== "success" ||
            !Array.isArray(result.data)
        ) {
            throw new Error("Unexpected response");
        }

        for (const guest of result.data) {
            if (
                !Object.hasOwn(LABELS, guest.status) ||
                typeof guest.registrationId !== "string"
            ) {
                throw new Error("Unexpected registration");
            }

            const bytes = await crypto.subtle.sign(
                "HMAC",
                key,
                encoder.encode(
                    `artist-waitlist:${guest.registrationId}`
                )
            );

            const id = Array.from(
                new Uint8Array(bytes),
                b => b.toString(16).padStart(2, "0")
            ).join("").slice(0, 10);

            rows.set(id, {
                createdAt: guest.createdAt || "",
                id,
                status: LABELS[guest.status]
            });
        }

        cursor = result.pagination?.nextCursor;

        if (!cursor) {
            if (result.pagination?.hasMore) {
                throw new Error("Incomplete pagination");
            }

            const requests = [...rows.values()]
                .sort((a, b) =>
                    a.createdAt.localeCompare(b.createdAt) ||
                    a.id.localeCompare(b.id)
                )
                .map(({ id, status }) => ({ id, status }));

            return { requests };
        }

        if (seen.has(cursor)) {
            throw new Error("Repeated cursor");
        }

        seen.add(cursor);
    }

    throw new Error("Too many pages");
}

// Public waitlist endpoint
export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        if (
            request.method !== "GET" ||
            url.pathname !== "/waitlist"
        ) {
            return json({ error: "not found" }, 404);
        }

        const cacheKey = new Request(
            `${url.origin}/waitlist`
        );

        const cache = caches.default;
        const hit = await cache.match(cacheKey);

        if (hit) return hit;

        try {
            const data = await readRegister(env);

            const response = json(
                data,
                200,
                `public, max-age=${CACHE_SECONDS}`
            );

            ctx.waitUntil(
                cache.put(cacheKey, response.clone())
                    .catch(() => {})
            );

            return response;

        } catch (error) {
            console.error("Waitlist diagnostic", {
                apiKeyPresent: Boolean(env.CAL_API_KEY),
                errorType: error.name,
                reason: [
                    "Missing secret",
                    "Cal API error",
                    "Unexpected response",
                    "Unexpected registration",
                    "Incomplete pagination",
                    "Repeated cursor",
                    "Too many pages"
                ].includes(error.message)
                    ? error.message
                    : "Unexpected runtime error"
            });

            return json({
                error: "waitlist currently unavailable"
            }, 503);
        }
    }
};
