# Running Moments

## Locally, with no accounts

    npm install
    npm run dev     # http://localhost:8930, data is lost when it stops
    npm test        # database and access-rule tests

`tools/dev-server.mjs` stands in for Supabase and replaces `dist/config.js` while it runs.
Phones cannot reach localhost, so use "Use this computer instead" for selfies.

## With Supabase

1. Create a project and run each file in `supabase/migrations/`, in order, in the SQL editor.
2. Put the project URL and anon key in `dist/config.js`. Never use the service_role key.
3. Under Authentication → URL Configuration, set the site URL and add `<site>/**` as a redirect.
4. Host `dist/` (for example on Cloudflare Pages, no build step). HTTPS is needed for cameras.

## Live test site

https://moments-dcj.pages.dev, on Cloudflare Pages project `moments`.
To redeploy after `npx wrangler login`: `npm run deploy`.

## Face matching

Faces are found with Human and turned into 128 numbers by SFace (`dist/faces.js`).
Faces are compared by cosine distance; `match_distance` in `private.settings` is 0.58
(`0005_tighter_cutoff.sql`). OpenCV publishes 0.637 for SFace, but in the first closed test
a stranger came out 0.636 from a member while real matches were all 0.56 or closer.
Lower is stricter. Re-checking a photo replaces its matches, so tightening takes effect
the next time each uploader opens the album.

Photos are checked on the uploader's device. While Moments is open there, it checks the
uploader's photos in every album every 30 seconds, so someone who joins gets existing photos
of them once each uploader has Moments open. Matching on a server would remove that wait.

`private.match_log` (from `0002_match_log.sql`) records the nearest distance for every
face found, for tuning during closed tests. It stores no face data. Drop it before launch.
