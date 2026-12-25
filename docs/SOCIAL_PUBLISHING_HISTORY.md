# Social publishing history

A read-only record of everything published to Instagram, Threads and YouTube, shown in CRM → Social → Publishing history. It reads records the server already keeps. It has no collection, job, schedule, approval step or platform call of its own.

`GET /v1/crm/social-posts/publishing-history` (permission `social.read`)

| File                                       | What it does                                  |
| ------------------------------------------ | --------------------------------------------- |
| `src/social/publishingHistory/record.js`   | One stored post or direct upload → one record |
| `src/social/publishingHistory/service.js`  | Filters, counts, series, topics, pages        |
| `src/social/publishingHistory/sources.js`  | The Mongo reads                               |
| `src/controllers/crm/publishingHistory.js` | HTTP answers                                  |
| `src/docs/publishingHistory.js`            | Swagger contract                              |

## Where the data comes from

| Record               | Used for                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------- |
| `AquaSocialPost`     | The original content and each platform's result (`publishing.instagram`, `threads`, `youtube`)                  |
| `AquaInstagramAsset` | Images published with `aquakart_publish_instagram`, without a social post. Assets a post refers to are left out |
| `McpOAuthClient`     | The client's name, for older records that kept only its id                                                      |

Not used: `McpOperation` (deleted after 30 days) and the audit log.

One post is one record, however many platforms it went to. Drafts and approved posts that nobody has sent or scheduled are not records.

## Status

The record's status is computed from the platform results, never from `post.status` (which stays `published` when only YouTube failed, and goes back to `approved` when only Instagram failed).

| Status       | Meaning                                                              |
| ------------ | -------------------------------------------------------------------- |
| `successful` | Live on every platform it was sent to. Skipped platforms don't count |
| `partial`    | Live on at least one; failed or unfinished on another                |
| `pending`    | Not live yet: scheduled, being sent, retrying or being checked       |
| `failed`     | Every attempt failed                                                 |

`needsCheck` is true while a platform's result is `uncertain`: it may be live, so don't post it again.

## Source

The source is who **made** the content. `release.mode` says how it went out: `staff` (approved by a person), `automatic` (a trusted MCP client, no review) or `direct` (straight to Instagram). So a Reel made by Claude and approved in the CRM is `claude_mcp` with release `staff`.

| Source           | Rule                                                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `claude_mcp`     | The MCP client's name, saved with the post or found from its registration, contains "Claude", or it signs in at claude.ai / claude.com |
| `crm_automation` | Client `content-automation`                                                                                                            |
| `crm_manual`     | Client `content-automation` with an Image studio job (a person asked for it), or `integration.source: crm`                             |
| `other`          | Another MCP client such as ChatGPT, or no client on record (`evidence: unverified`)                                                    |

An MCP client chooses its own name when it registers, and staff approve it on the consent page. Records whose client can't be verified are never shown as Claude.

## Branding

For Reels imported through MCP, from the version in use (`reel.render.video` against `reel.external.variants`):

- `preserved`: the client said the video already carries the branding (`preBranded`), and no overlay was added. `keptAsUploaded: true` means the exact file that was sent, not re-encoded.
- `no_overlay`: no overlay added, and the client didn't say the video was branded.
- `overlay_added`: the server's logo and `aquakart.co.in` were added. Imports from before the overlay switch always had it.
- `not_applicable`: not an imported video.

`preBranded` is the client's statement; the server doesn't look for a logo in the picture.

## Counts

- `content`: unique originals that went live.
- `publications`: live publications, one for each platform. A Reel live on three platforms is 1 content and 3 publications.
- Instagram Stories are not counted. They are in `story`.
- `periods` (today, this week, this month) follow every filter except the dates. Weeks start on Monday.
- `series` has one bucket for each `groupBy` day, week or month: the last 30 days, 12 weeks or 12 months without dates, at most 92 buckets (`truncated`). Content that went live on two platforms on different days counts once in each bucket, so bucket `content` can add up to more than the total.
- Days are in the content settings' time zone (Asia/Kolkata).

## Filters

`from`, `to` (YYYY-MM-DD), `platform`, `topic`, `source`, `status`, `q`, `groupBy`, `page`, `limit` (at most 100). A bad value answers 400 `VALIDATION_FAILED` with `details.field`.

- A record is in a date range if any of its platforms went live in it; if it isn't live, by its last try or planned time.
- `topic` is the campaign topic, else the imported Reel's category, the blog title or the researched topic. Direct uploads have none.
- `statusCounts` ignores the status filter, so the CRM can show all four counts.

## After the media cleanup

The cleanup deletes the temporary files, not the post. The record keeps its texts, times and live links; `media.removed` is true and the deleted file's URL is null.

## Limits

- Computed on each request from at most 5,000 posts and 5,000 direct uploads, newest first (`truncated: true` beyond that).
- `language` is only what was recorded (the import or the YouTube details). It is null for other posts.
- A direct Instagram image uploaded again after its cleanup reuses its record, so only the latest publication of that image is known.
- Posts published before the source was recorded are `other`.

## Tests

`node --test test/publishingHistory.test.js` (fixtures only).
