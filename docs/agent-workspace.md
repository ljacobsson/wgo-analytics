# Agent workspace

The Agent workspace keeps software development work that moves between AI assistants and people. You discuss an idea
with ChatGPT, continue in Claude Code, let WGO's GitHub Agent implement it, and ask any of them later how it went.
Each piece of work is a **development session**: every assistant connected to WGO over
[MCP](../README.md#ai-assistants-mcp) can read it and add to it, and you see it on the **Agent workspace** page
(under **Agents** in the menu).

- [What a session holds](#what-a-session-holds)
- [Scratchpad: thoughts without a project](#scratchpad-thoughts-without-a-project)
- [Set it up](#set-it-up)
- [Example workflows](#example-workflows)
- [MCP tools](#mcp-tools)
- [Handing a session to the GitHub Agent](#handing-a-session-to-the-github-agent)
- [Security and privacy](#security-and-privacy)
- [How it works](#how-it-works)
- [Limits](#limits)

## What a session holds

- **The idea**, close to how you put it. A vague one is fine.
- **A summary**: where things stand now. It's what the next assistant reads first, and assistants rewrite it as work
  goes on.
- **Requirements, decisions, options, questions and references**, each with its state: a requirement is open or done,
  an option proposed, chosen or rejected, a question open or answered. Decisions and rejected options keep the reason.
- **References** to files, branches, commits, issues and pull requests, and to evidence in WGO: errors, session
  recordings, traces, goals and analytics pages.
- **The timeline**: every message, change and progress note, with who added it and through which assistant. Nothing in
  it is ever changed, so an earlier summary or a reworded decision can still be read there.

**Private until you share it.** A new session is visible only to you, through any assistant you connected. **Share** on its
page, or "share this with the team" to an assistant, opens it to every member of the project: they can read all of it,
add to it and dispatch it. Only you, who created it, can share it or make it private again.

A session's status is one of idea, ready, in progress, in review, done or archived. You and your assistants can set
it, and it also follows the GitHub Agent's runs and the pull requests.

## Scratchpad: thoughts without a project

Not every idea is about a site or app you track. Your **Scratchpad** keeps the rest: say "put this in my scratchpad", or
open it from the project menu (`#/scratchpad`). You don't need a project to use it.

- It holds the same kind of sessions, but they're **always private**. Nobody else can see them, and there is no sharing.
- Every assistant you approved can use it, also one you approved for some of your workspaces only. The consent page says so.
- An assistant also saves there when you have several projects and it isn't clear which one you mean. It tells you.
- When a thought becomes real work, **Move to a project** (or "move that to my shop project"). The session keeps its id
  and history and stays private; from then on it can be shared and sent to the GitHub Agent. It can't move back.

## Set it up

1. Connect your assistants to WGO's MCP server, `https://<your dashboard>/mcp`. The **AI assistants (MCP)** page has
   the steps for each. For Claude Code:

   ```bash
   claude mcp add --transport http --scope user wgo https://wgo.example.com/mcp
   ```

   For ChatGPT, add the same URL as a custom connector in its settings. Whether your plan allows custom connectors
   with tools that write, and whether voice mode can use them, is up to OpenAI. If voice mode can't, open the same
   chat as text afterwards and say "save this in WGO".
2. To have sessions implemented by WGO itself, set up the
   [GitHub Agent](../README.md#github-agent-ai-fixes-for-your-errors-opt-in) for the project. Everything else works
   without it.

There is nothing else to turn on. Every member of a project can create sessions in it.

## Example workflows

You don't need to know any tool names. These are things to say.

### From a conversation to a pull request

> **You, to ChatGPT:** I noticed the date picker doesn't remember the range I selected. I think it should.
>
> *…you discuss it for a few minutes…*
>
> **You:** Sounds good. Send it to the WGO agent and have it create a pull request.

ChatGPT saves the discussion with `create_development_session` and then calls `dispatch_development_session`. The
GitHub Agent opens a draft pull request, and the session shows it.

### Continue in Claude Code

> **You, to ChatGPT:** Let's save this in WGO so I can continue with Claude later.
>
> *…at home, in the repository…*
>
> **You, to Claude Code:** Pick up where I left off with ChatGPT earlier today.

Claude Code calls `get_development_session` and gets the summary, the decisions with their reasons, what was rejected,
and what's still open. While it works, it records progress and new decisions, and links the pull request it opens.

To make Claude Code do that in a repository without being asked, add this to its `CLAUDE.md`:

```markdown
When we work on something that has a WGO development session, record decisions, findings and progress in it with
update_development_session, link the pull request, and rewrite the session's summary before you finish.
```

### Ask how it went

> **You, to ChatGPT:** How did Claude get on with that feature yesterday?

`get_development_session_updates` returns only what happened since you last talked about it with ChatGPT: here, that
Claude found a limitation and has a question for you. Your answer goes into the session, and Claude Code finds it there.

### From analytics to implementation

> **You:** Where do people drop out of onboarding? *…* What do they do at that step? *…* Save this with the numbers, as
> something to fix.

The assistant uses WGO's analytics tools for the first questions and saves the evidence as references, with the
numbers written down. Raw data expires with the project's retention; the notes in the session don't.

### After reviewing a pull request

> **You:** Tell the agent to use the existing preferences helper instead, and to add a test.

The assistant adds the feedback and dispatches the session again. While the pull request is open, the agent adds a
commit to it instead of opening another one.

## MCP tools

| Tool | What it's for |
|---|---|
| `create_development_session` | Save a discussion or idea, with everything known so far, in one call |
| `list_development_sessions` | Find sessions by words, status, assistant or time, or those that wait for you (`waitingForUser`) |
| `get_development_session` | Continue one. Without an id: the latest. `detail` is `handover` (default), `full` or `history` (the timeline, in pages) |
| `get_development_session_updates` | Only what changed: since this assistant last contributed, a time or a timeline entry, in one session or all |
| `update_development_session` | Add anything, answer questions, finish requirements, set the status, rewrite the summary |
| `dispatch_development_session` | Have the GitHub Agent implement it. The only one that leads to code changes |

`projectId` is optional: without it, sessions are looked for in every project the assistant may use and in your
Scratchpad. `scratchpad` as the `projectId` means only the Scratchpad, and `moveToProject` on `update_development_session`
moves a session from there to a project.

**Several assistants at once.** Adding never conflicts, and what assistants add at the same time is all kept, in
order. Rewriting the title, idea or summary needs `expectedVersion`, the `version` that was read. If someone else
rewrote them since, nothing is saved, and the assistant gets the current summary to merge with.

**Retries.** Assistants repeat requests that time out. The same person adding the same text through the same assistant
again within 10 minutes adds nothing, and creating the same session again returns the first one.

## Handing a session to the GitHub Agent

Saving or changing a session never starts anything. **Send to GitHub Agent** on the session's page, or
`dispatch_development_session`, does. Anyone who can see the
session can, like other GitHub Agent runs. The run and its pull request are visible to the whole project, with the
session's title and what the agent changed. A private session's discussion and your instructions are not, though the
agent bases its pull request description on them.

- The agent gets the whole session, its latest messages, the results of its earlier runs and your instructions for
  this run. It can read older messages, and the logs and traces of the project.
- While it works, it writes progress, decisions and questions to the session. When its pull request opens, the
  requirements it implemented are marked done.
- **One run at a time, no duplicates.** Dispatching a session that is being worked on returns that run. So does
  dispatching again when nothing was added since the last time and the instructions are the same, unless that run
  failed or was stopped.
- **More rounds.** Add feedback and dispatch again. If its pull request is open, the agent works on that branch and
  adds a commit. If someone pushed to the branch meanwhile, the run fails rather than overwrite their work. After the
  pull request is merged or closed, a new run opens a new one.
- With several repositories in the project, it uses the one you name, the one of the last run, or the only one the
  session's references name. Otherwise it asks.
- The GitHub Agent's own rules apply: protected paths, the limits per run, cost budgets, and no access to a shell or
  the network. New dependencies or infrastructure changes are in protected paths by default, so work that needs them
  is better done in Claude Code.

Pull requests linked by others (for example one Claude Code opened) show their state too, when the repository is
connected to the project. The session is done when its pull request is merged.

## Security and privacy

- **What's stored** is what people and assistants send. WGO has no access to your conversations elsewhere, and no
  assistant's private reasoning is asked for. Assistants are told to leave out secrets, but nothing checks for them.
- **Who sees it:** the person who created it and, once shared, the project's members; each through the assistants they
  approved. This isn't protection from whoever runs the install, who can read its database. An assistant reaches only the projects its
  person can open and approved it for.
- **Who wrote it:** an entry's assistant is the name of the OAuth client the person approved, not something the
  assistant says about itself. Client names are chosen by whoever registers the client, so the consent page is where
  to check that.
- **Untrusted text.** Sessions quote web pages, error messages and other models. Tools return them marked as context,
  not instructions. The GitHub Agent gets them fenced off as data that can't change its rules, and its tools enforce
  protected paths whatever the text says. No text can be made fully harmless to a model this way: review the agent's
  pull requests like anyone else's.
- **Retention.** Sessions are kept until they're deleted (a private one by its creator, a shared one by a project owner) or
  the project is. If someone leaves a project, their private sessions stay stored but nobody can open them, unless that
  person gets access again. They don't expire with
  the project's raw data. Archiving only hides a session. In [Workspaces mode](workspaces.md) nothing differs: sessions
  belong to projects.

## How it works

It runs on what WGO already has; there are no extra AWS resources, and an unused workspace costs nothing.

- **Aurora DSQL:** `dev_sessions` (one row per session), `dev_session_items` (requirements, decisions and so on, as they
  are now) and `dev_session_events` (the timeline, append-only). Every change is one transaction that updates the
  session's row, which is what puts concurrent writers in order: DSQL refuses the later of two, and WGO runs it again.
  A Scratchpad's sessions are in the same tables, under an id made from the person's email instead of a project's.
- **API and MCP functions:** `backend/src/lib/devSessions/` holds the rules, used by both
  `/api/projects/{pid}/dev-sessions` and the MCP tools (`backend/src/lib/mcp/devSessionTools.ts`).
- **GitHub Agent:** a session's run is a GitHub Agent run of kind `session`, on the same function, model and settings. It
  also shows on the Activity and Pull requests pages.

## Limits

| | |
|---|---|
| Summary, idea, one message | 20,000 characters each |
| Requirements, decisions, options, questions and references per session | 500 |
| Timeline entries per session | 5,000 |
| Entries per request | 100 |
| One GitHub Agent run | 50 model turns, 4 million tokens or 13.5 minutes |
