# Git

Open a Project in Desktop and select **Git** from the ribbon to show the **Repositories** sidebar. Repository operations run on that Project's Server and require the `project.repositories` extension permission. Git authentication and commit identity use the Server's existing Git configuration. The Project must use a local file system on the Server.

Creating merge commits, cherry-picking, and replaying commits during a rebase require Git 2.40 or later on the Server.

The sidebar, History and Compare share an in-memory cache and a change stream for the current Project. The Server watches the working directory and Git metadata, including changes made outside Desktop. During a disconnect, the views mark displayed data as potentially stale. Desktop reconnects automatically and requests current state. **Refresh** forces a new read.

When running the Server behind a reverse proxy, disable response buffering for `/api/files/repositories/watch` and allow long-lived `text/event-stream` responses. The Server sends a heartbeat every 20 seconds while idle.

## Sidebar

Pick a repository. The **Branches** tab shows worktrees, local branches, and remote-tracking branches, with upstream and checkout information. Select a branch to open its history in a preview tab, or double-click to pin the tab. Use a branch's menu to compare it, update it from a remote branch, or create a branch from it.

Use **Load more branches** in the sidebar or a reference picker to see the next page of remote branches. Filtering searches all remote branch names, including pages you have not opened. Reference pickers also search commit subjects.

- **Checked-out branches** are listed with their location: the main checkout or a feature worktree. The Files tab shows that directory as it is on disk. Selecting a file opens it in Desktop's File view, where it can be edited and its uncommitted diff shown with **Only diff**. **Changes** groups files under **Staged** and **Unstaged** in a tree. Selecting a change opens the corresponding diff in Desktop. Use **Stage** or **Unstage** on a file, directory, or group. Enter a multiline commit message or use **Generate commit message** to draft one from the staged diff. Choose the model for the current Server in **Settings → Extensions → Git → Settings**. Click **Commit**, or press **⌘Enter** on macOS or **Ctrl+Enter** elsewhere, to commit the staged changes. Changes refresh after each operation and when the Server reports a change.
- **Other branches** are read-only. The Files tab shows the committed tree, and selecting a file opens its committed content in the read-only **Repository File** view. Binary files and files over 2 MiB are not shown.
- **Detached HEAD worktrees** are listed with their location and cannot be selected. The menu of a feature worktree offers **Delete feature**, which works like the management view's **Delete feature**.

**Checkout** switches the repository's main directory to the selected branch. A remote branch uses a corresponding local tracking branch.

**Delete** removes a merged local non-default branch and its linked worktrees after confirmation. **Delete Directory** removes a clean linked worktree and keeps its branch. **Delete Directory & Branch** removes the branch and its linked worktrees. Detached worktrees can use **Delete Directory**.

**Fetch** refreshes remote-tracking branches. The **New** menu offers **New branch**, **New feature**, and **Clone repository**. **Manage repositories** and **Proxy settings** are in the **More** menu.

**Push** sends the selected local branch to the same branch name on `origin`. Use the toolbar button or the branch menu and confirm the destination. Git sets an upstream if the branch has none. Existing tracking settings stay unchanged. Push uses the Project proxy settings and leaves staged and unstaged changes untouched.

To replace remote commits after a rebase, select **Force Push** in the **Push** dialog, review the warning, and confirm. The checkbox starts unchecked each time. Git uses `--force-with-lease` with the remote commit known when the dialog opened. If the remote branch has changed, fetch and review the new commits before trying again.

## History and Compare

**History** shows the commit graph, authors, dates, branch names, and tags. Drag the boundaries between the column headers (or focus one and use the arrow keys) to resize Graph, Author, Date and Commit; Description takes the remaining width, and double-clicking a boundary restores that column's default width. The widths are kept in the view's local storage. Select a commit for its full message and changed files, with unified or split diffs. In **Changes**, switch between **List** and **Tree** to view the files changed by the commit. The **File tree** tab browses the full snapshot at that commit. Select multiple commits to cherry-pick them onto a local branch.

**Compare** shows the common ancestor and the commits unique to each reference. Equivalent patches are marked with `=`. Select commits from one side to open them in History or cherry-pick them onto the other side when it is a local branch.

**Update from remote** fetches `origin` when you select **Update**, then applies the selected fast-forward, merge, or rebase mode. If you leave the remote branch unset, the update uses the branch's upstream or a matching branch on `origin`. **New branch** creates a branch at the selected reference and leaves the current checkout in place.

Merge, rebase, and cherry-pick move the local target branch. If the target is checked out in the Project, its worktree is updated and unrelated local changes keep their staging state. Conflicting updates and targets checked out outside the Project are rejected.

## Management view

Repository and feature views are derived from the Project directory and Git:

- When the Project directory is a Git repository, the extension manages that single **main checkout**. Its name is the Project directory name, and its feature worktrees use `.worktrees/<feature>`. Clone is unavailable for that Project.
- Otherwise, each Project-root subdirectory with a `.git` directory is a **main checkout**, including repositories cloned outside the extension. Feature worktrees use `.worktrees/<feature>/<repo-name>`.
- A main checkout's default branch is `origin/HEAD`, or the current branch when that is missing.

Workflow:

1. **Clone** a repository by URL (HTTPS, `ssh://`, `user@host:path` or `git://`). The default destination is **Project subdirectory**, whose name defaults to the last URL segment without `.git`. Choose **Project root** to clone into an empty Project directory; this uses the Project directory name. Git checks out the remote default branch.
2. **New feature**: enter a name and select repositories. A Project-root repository is selected automatically. Your local date is prefixed as `yyMMdd-`, and each worktree starts on that branch from the local default branch. A Project-root repository uses `.worktrees/<yyMMdd>-<feature-name>`; repositories in subdirectories use `.worktrees/<yyMMdd>-<feature-name>/<repo-name>`. **Add repositories** appears when eligible repositories have no worktree in the selected feature. The first feature adds `/.worktrees/` to the root `.gitignore`.
3. Develop and commit in the worktrees with your usual tools. **Switch** moves a worktree to another branch, or creates one from its current HEAD.
4. **Merge** opens a dialog prefilled with the feature branch as the source and the default branch as the target. The default mode creates a merge commit. Configure Git `user.name` and `user.email` on the Server first.
5. **Sync** fetches `origin` and fast-forwards the default branch; **Sync all** does this for every main checkout.
6. **Delete feature** removes every worktree in the selected feature, its Git registration and the feature directory after confirmation. Git branches are kept. When worktrees have uncommitted changes, the confirmation names them and **Discard changes and delete** discards those changes. All worktrees are checked before deletion; unlock locked worktrees and deinitialize submodules before deleting a feature.

A main checkout on a different branch offers **Restore** to switch back to the default branch. **Checkout**, **Switch**, and **Restore** keep local changes when Git can switch branches safely. If switching would overwrite local changes, Git stops and reports the affected files.

## Proxy

Open **Proxy settings** in the sidebar's **More** menu or select **Proxy** in the management view. Enter a **Proxy URL**, for example `http://127.0.0.1:7890` or `socks5h://127.0.0.1:7890`, and select **Save**. Settings are saved separately for each Server and Project. Clone, Fetch and Push use the current Project's setting, including the fetch performed by Sync and Update from remote. The proxy address must be reachable from the Project's Server.

HTTP, HTTPS, SOCKS4, SOCKS4a, SOCKS5 and SOCKS5h proxy URLs can be used for HTTPS repositories. Git receives the proxy through command-specific `http.proxy` and `remote.origin.proxy` configuration. Leaving the field empty uses the Server's existing Git configuration. SSH and `git://` repositories use their existing Server transport configuration. See the [Git proxy documentation](https://raw.githubusercontent.com/git/git/master/Documentation/config/http.adoc) and [curl proxy URL formats](https://curl.se/libcurl/c/CURLOPT_PROXY.html).

Build from `src` with `pnpm --filter @agw/extension-bare-repository build`. Desktop's bundled-extension build discovers this package and installs its `dist/` directory.

Run the proxy settings component tests from `src` with `pnpm test:repository-proxy`. They use the extension SDK and Desktop's file system implementation to check saving, clearing, validation, independent settings for each Server and Project, and context changes. Server proxy transfer tests run with `dotnet test tests/Agw.Files.Tests` from the repository root.

Build `src/server/Agw.Standalone.Host` with `dotnet build` from the repository root, then run `pnpm test:repository-workspace` from `src`. The Chromium component tests exercise the dialogs and run branch operations against a local Host and Git repositories.
