---
title: "Implement, review, and commit code"
description: "Let one agent write code and another review it in an Agentflow, then decide whether to rework or commit."
weight: 10
lastmod: 2026-12-26
translationKey: docs/examples/code-review-flow
---

In this flow Codex changes the code, Claude Code reviews the changes, and you choose between rework and commit. Using a separate agent for review keeps the review independent of the implementation discussion.

```mermaid
flowchart LR
    I[Input] --> C["Coding"]
    C --> K["Checkpoint"]
    K --> M["Clear Messages"]
    M --> R["Code Review"]
    R --> H{"Human Gate"}
    H -->|"Request changes"| C
    H -->|"Commit"| G["Commit"]
    G --> O[Output]
```

## Prepare

1. Install and sign in to Codex and Claude Code on the Server host. The Server must use InProcess execution, the Standalone default.
2. Create a Project whose primary directory is a Git repository. A separate feature directory works best; see [Git repositories and feature worktrees]({{< relref "/docs/guides/git-worktrees" >}}).
3. Make sure `git status` shows no uncommitted changes, so that the flow's edits are easy to recognize.

## Create three agents

In **Agents → Create**, set **Agent Type** to `External`:

| Display Name | External Agent | Purpose |
| --- | --- | --- |
| Coding | Codex | Implement the request |
| Code Review | Claude Code | Review the changes |
| Commit | Codex | Create the commit |

Send each one a small task in Chat to confirm that it runs in the right directory.

## Build the flow

1. Open **Agentflows** and create a flow. **More options → Templates → Review loop** is a good starting point.
2. Add and connect the nodes shown above, and fill in **Instructions** for the agent nodes:

   **Coding**

   ```text
   Implement the request in the current working directory.
   If the input is review feedback, change only what the feedback covers.
   Run the tests related to the change, then list the changed files and test results.
   Do not create a Git commit.
   ```

   **Code Review**

   ```text
   Run git status and git diff, then review the uncommitted changes in the working directory.
   Report only problems that cause errors, data loss, or clear maintenance trouble.
   For each problem give the file, line, reason, and suggested fix. If there are none, say it is ready to commit.
   Do not modify any files.
   ```

   **Commit**

   ```text
   Create one Git commit from the current uncommitted changes.
   Use a Conventional Commits message that explains the purpose of the change.
   Do not push and do not modify code.
   ```

3. Select the Human Gate. Set **Prompt** to “Read the review and choose the next step”, add the **Choices** “Request changes” and “Commit”, and turn on **Allow a text reply**.
4. Connect “Request changes” back to Coding and “Commit” to Commit.
5. Resolve everything in the **Problems** panel, then click **Save**.

Clear Messages drops the upstream text before the review, so the reviewer works from the actual diff.

## Try it

Start in the **Run** panel with something small, such as “Add a license line at the end of the README”, and check that:

- The review refers to the files that really changed.
- Choosing “Request changes” with a comment passes the comment to Coding.
- Choosing “Commit” creates a commit you can see with `git log -1`.

The **Run** panel uses the default Project. Once the structure works, click **Publish**, then select your Project and this Agentflow in Chat for real work.

## Rework and resume

- To repeat the review, click **Resume** on the Checkpoint card; the finished implementation is kept. In InProcess mode, checkpoints are unavailable after a Server restart.
- To point at specific lines, inspect the diff in **Files** and put your conclusions in the Human Gate reply.
- Reject ends the flow and leaves the changes in the working directory.

## Variations

| Goal | Approach |
| --- | --- |
| Review from several angles | Put security and performance reviewers in a Concurrent Block, followed by a summarizing agent |
| Commit automatically when clean | Have the reviewer return structured output and route with **Branch** on `Result field` |
| Trigger other work after the commit | Add a **Publish Events** node after Commit; see [Agentflow]({{< relref "/docs/guides/agentflows" >}}) |

The `Result field` condition needs a custom agent with both **Generate Turn Summary** and **Response Schema** enabled as its source.
