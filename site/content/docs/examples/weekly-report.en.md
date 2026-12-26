---
title: "Weekly project report"
description: "Have a custom agent read project notes and write a report, verify it by hand, then schedule it."
weight: 20
lastmod: 2026-12-26
translationKey: docs/examples/weekly-report
---

Every Monday morning, this example reads progress notes from a project directory and writes a Markdown report. It makes a good first scheduled task because both input and output are files, so the result is easy to check.

## Prepare the material

Assume the Project's primary directory is `/work/demo` and the team keeps daily notes in `notes/`:

```text
/work/demo/
├── notes/
│   ├── 2026-12-21.md
│   └── 2026-12-22.md
└── reports/
```

Create a Project with this directory as its **Primary directory**. With Docker, use the path inside the container.

## Create the agent

1. In **Agents → Create**, add a custom agent with the **Display Name** “Report assistant” and a working **Model Provider**.
2. Enter these **Instructions**:

   ```text
   You prepare the weekly project report.

   1. List notes/ and read only files whose date is within the last 7 days.
   2. Summarize three sections: Completed, Open issues, Suggestions for next week.
   3. Cite the source file name for every item.
   4. Write reports/<today>.md with the date as YYYY-MM-DD, overwriting an existing file.
   5. If there are no notes in the last 7 days, create no file and say that none were found.

   Use only facts from the notes. Do not guess progress.
   ```

3. Select **File Access** in **Tools**; it includes both read and write tools. Save.

## Verify by hand

1. In Chat, select the Project and the agent, and send “Today is 2026-12-28. Write this week's report.”
2. When a file write asks for approval, check that the path is under `reports/`.
3. Open the file in **Files** and confirm that a few items appear in the cited notes.
4. Send the same request again and confirm that it overwrites the same file without duplicating content.

Repeated runs must be safe: a failed Job is retried automatically, so the same task can run more than once.

## Schedule it

Open **Jobs** and create a task:

| Field | Value |
| --- | --- |
| Project | The Project above |
| Target | Report assistant |
| Instructions | “Write the report for the last 7 days. Determine today's date in UTC first.” |
| Schedule | `Cron`, `0 1 * * 1` |

`0 1 * * 1` means Mondays at 01:00 UTC, which is 09:00 in Beijing. Check **Next Run** after saving.

When the Job fires, the conversation title carries the trigger time in UTC and the event is passed to the agent. Scheduled runs use Full access and never wait for approval, so give the agent only the tools it needs.

To see a scheduled run right away, create a `Once` task a few minutes ahead first.

## Check the result

1. In **Job Logs**, look at **Result** and click **Go to Chat** for the full run.
2. Check that a new file appears in `reports/`.
3. If the content is off, open **Overview → Trace** to see which files were actually read.

## Extend it

- Notify when done: add the **Notification** ToolBlock and state in the instructions when to send.
- Trigger other work: add the `publish_events` tool, publish a `report.ready` event, and create a [subscription]({{< relref "/docs/guides/events" >}}).
- Require human confirmation: use an Agentflow as the target. Its agents can ask with `ask_user_question`, and the run continues after you answer in the conversation or an enabled [Feishu]({{< relref "/docs/guides/feishu" >}}) channel. Run flows with a Human Gate from Chat.
