# Automatic publishing (trusted MCP clients)

Normally every social post waits for a person to approve it in the CRM. Automatic publishing lets a trusted MCP client, such as Claude Code, publish a post without that approval: right away, or at a set time.

It uses the existing publishing path: the `social-scheduled-publish` job, the never-twice Instagram flow, the Story option and the separate Threads cross-post. Only the approval step is skipped. Every other check still runs.

Related: [Finished Reels from MCP clients](MCP_REEL_IMPORT.md), [Social drafts](SOCIAL_DRAFTS.md), [Reels and scheduling](SOCIAL_REELS.md), [Threads](SOCIAL_THREADS.md).

## Publish modes

| Mode             | What happens                                                                           |
| ---------------- | -------------------------------------------------------------------------------------- |
| `manual`         | Default. The post is a draft until staff approve it and press Publish now or Schedule. |
| `auto_now`       | Approved automatically and published within seconds by the scheduled-publish job.      |
| `auto_scheduled` | Approved automatically and published at `publishAt` (1 minute to 60 days ahead).       |

The mode is stored on the post (`publishMode { mode, at, client, setAt, note }`). An automatic approval is marked (`review.auto`, `publishSchedule.auto`, `publishSchedule.client`), so the CRM and the audit log always show that no person approved it.

## What it needs

All four, every time:

1. **Master switch on.** Social → Settings → "Automatic publishing" (`social.autoPublish.enabled` in Blog Automation settings). It is off by default and needs `settings.manage` to change.
2. **The MCP scope `social:autopublish`** in the client's OAuth grant. Staff can only grant it if they have the CRM permission **`social.autopublish`**, which no role has by default. Add it only for people who can also publish (`social.review` + `instagram.publish`).
3. **Instagram configured** on the server.
4. **A publishable post.** These are the same checks as approving and publishing in the CRM:
   - the poster;
   - the caption rules;
   - for a Reel, a ready and checked video;
   - the silent-Reel setting;
   - Instagram among the platforms.

## MCP tools

| Tool                           | Fields                                                                                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `aquakart_create_reel_draft`   | `publishMode`, `publishAt`. Creates the post, then applies the mode.                                                                           |
| `aquakart_update_social_draft` | `publishMode`, `publishAt`. Sets the mode on an existing draft; calling it again reschedules a pending automatic publish; `manual` cancels it. |

`aquakart_create_social_draft` (picture posts) has no mode at creation. Create the draft, then call `aquakart_update_social_draft { publishMode }`.

Refusals:

| Code                         | When                                                                                        | What was created      |
| ---------------------------- | ------------------------------------------------------------------------------------------- | --------------------- |
| `INSUFFICIENT_SCOPE`         | The grant has no `social:autopublish`                                                       | Nothing               |
| `AUTO_PUBLISH_DISABLED`      | The master switch is off                                                                    | Nothing               |
| `INSTAGRAM_NOT_CONFIGURED`   | Instagram isn't set up                                                                      | Nothing               |
| `VALIDATION_FAILED`          | `publishAt` missing, too soon or more than 60 days ahead                                    | Nothing               |
| `publishMode.applied: false` | The draft was created, but the post fails a publishing check (for example `AUDIO_REQUIRED`) | The draft, for review |

The first four are checked before anything is created. The last one leaves the draft in the approval queue and reports why it wasn't published automatically. The draft is never lost, and a retry never makes a second post.

## Safety

- **Checked twice.** The mode's checks run when it is set, and again right before publishing: the master switch plus every publishing check. If the switch was turned off, or a check fails, the post goes back to review (`draft`, `publishMode.mode: "manual"`, schedule `cancelled`) and staff get a "not published" notification. It is never published.
- **People can always take over.**
  - The CRM's "Switch to manual approval" (`POST /v1/crm/social-posts/:id/publish-mode/manual`, `social.review`) cancels a pending automatic publish and returns the post to draft.
  - Cancelling the schedule in the CRM does the same.
  - So do editing, rejecting, replacing the video or changing the branding overlay.
- **No duplicates.**
  - Draft creation is idempotent: the same key, the same upload or the same video file returns the same post.
  - Publishing claims the post with a lease, and the Instagram asset refuses a second publish.
  - A retry after a timeout or a restart reconciles with Meta first.
  - The Threads cross-post is a separate step, so a failed Threads post never republishes the Instagram Reel.
- **Retries.** Transient Meta and storage failures retry with backoff (1, 2, 4… minutes, at most 30, 6 attempts), as for scheduled posts. Others fail at once. The error is shown on the post.
- **Status and logs in the CRM.** The review drawer shows:
  - the mode ("Automatic · publish now" / "Automatic · at <time>", and the client);
  - the publish state;
  - the last error and the next retry;
  - a publishing log (`post.log`: drafts, automatic approval, attempts, cancellations).

  Audit actions:
  - `mcp.social.autopublish`;
  - `crm.social.publish_mode_manual`;
  - `crm.social.schedule_cancel`;
  - `crm.social.reel_overlay`.

- **Other workflows keep manual approval.** Content automation, Drive drafts, CRM-made posts and any MCP call without `publishMode` stay `manual`.

## Turning it on

1. Deploy, and verify the end-to-end flow with `publishMode: "manual"` first.
2. In the CRM, give `social.autopublish` to the staff member who connects Claude Code (Roles), and switch on Social → Settings → Automatic publishing.
3. Reconnect Claude Code (`/mcp`) and grant `social:autopublish`.
4. Test with `auto_scheduled` a few hours ahead. Check the post in the CRM, then switch it to manual (nothing is published).

To stop everything at once, switch the master switch off. Waiting automatic posts go back to review at their publish time.

No recurring schedule is created by this feature. Nothing publishes until a client asks for an automatic mode while the switch is on.

## Code

- `src/services/mcp/socialTools.js`: `preflightPublishMode`, `applyPublishMode`, `applyModeAfterCreate`, `backToManual`, `setManualPublishing`.
- `src/social/publishSchedule.js`: `publishDue` re-checks automatic posts.
- `src/models/socialPost.js`: `publishMode`, `publishSchedule.auto` / `client`, `review.auto`.
- `src/content/settings.js`: `social.autoPublish.enabled`.
- `src/constants/permissions.js`: `social.autopublish`.
- `src/services/mcp/config.js`: the `social:autopublish` scope.

Tests: `test/mcpReelImport.test.js` (the "autopublish:" cases).

## YouTube

Automatic publishing covers YouTube Shorts with the same scope, permission and master switch: add `youtube` to `platforms` (and `youtube` metadata) on `aquakart_create_reel_draft` / `aquakart_update_social_draft`. YouTube is queued when the publish run starts and fails on its own; a YouTube-only Reel skips Instagram. See [YouTube Shorts](SOCIAL_YOUTUBE.md).
