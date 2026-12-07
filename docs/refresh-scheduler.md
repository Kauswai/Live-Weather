# 30-minute storm and warning refresh

The cyclone and warning feeds (NHC, JMA, JTWC, IMD, GDACS, NDMA SACHET) block
requests from web pages (no CORS headers), so `pipeline/fetch_tropical.py` has to
build `LiveWeather/data/tropical.json` on GitHub and redeploy the site.

GitHub's own `schedule` trigger is "best effort": in late November and early
December 2026 the "every 30 minutes" cron actually ran every 6 to 24 hours.
Runs started through the `workflow_dispatch` API are not throttled that way, so
an outside scheduler calls that API every 30 minutes. The `schedule` trigger
stays in the workflow as a backup.

The site marks the storm list "may be out of date" (amber) when the feed is more
than 90 minutes old, so a stopped scheduler is visible.

## 1. Create a GitHub token

1. Open <https://github.com/settings/personal-access-tokens/new> (fine-grained token).
2. **Token name:** `SkyPulse refresh`. **Expiration:** the longest allowed; note
   the date, because the refresh stops when it expires.
3. **Repository access:** *Only select repositories* → `Kauswai/Live-Weather`.
4. **Permissions → Repository permissions → Actions:** *Read and write*.
   Nothing else is needed (Metadata: read-only is added automatically).
5. Generate it and copy the token (it is shown once).

The token can only start and read workflow runs in this one repository.

## 2. Create the cron job on cron-job.org

1. Sign up (free) at <https://cron-job.org> and choose **Create cronjob**.
2. **Common** tab
   - **Title:** `SkyPulse storm refresh`
   - **URL:** `https://api.github.com/repos/Kauswai/Live-Weather/actions/workflows/deploy-pages.yml/dispatches`
   - **Execution schedule:** *Custom* → minutes `7,37`, every hour, every day
     (matches the backup cron; any two minutes 30 apart work).
3. **Advanced** tab
   - **Request method:** `POST`
   - **Headers:**
     - `Accept: application/vnd.github+json`
     - `Authorization: Bearer <your token>`
     - `X-GitHub-Api-Version: 2022-11-28`
     - `Content-Type: application/json`
   - **Request body:** `{"ref":"main"}`
   - **Treat redirects with HTTP 3xx as success:** off.
4. Turn on **Notify me when execution fails** (Notifications tab) so an expired
   token is noticed.
5. Save, then use **Test run**. A good response is **HTTP 204** with an empty
   body, and a new "Deploy site to GitHub Pages" run appears under the
   repository's Actions tab with the event `workflow_dispatch`.

Common errors: **401** means the token is wrong or expired; **403** means the
token lacks *Actions: Read and write* or is not scoped to this repository;
**422** means the body is missing `"ref":"main"`.

## Notes

- Each run redeploys GitHub Pages: 48 runs a day is well within Pages and
  Actions limits for a public repository.
- If two runs overlap, the workflow's `concurrency: pages` group queues the
  second one instead of cancelling.
- Any other HTTP scheduler (a Cloudflare Worker cron, a home server's crontab)
  can make the same POST; only the token and the URL above are needed.

```bash
curl -X POST \
  -H "Accept: application/vnd.github+json" \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  https://api.github.com/repos/Kauswai/Live-Weather/actions/workflows/deploy-pages.yml/dispatches \
  -d '{"ref":"main"}'
```
