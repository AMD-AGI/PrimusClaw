// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A stand-in for the GitHub REST and GraphQL API, as a `fetch`.
 *
 * It answers from plain fields a test replaces and records every request, so
 * "nothing was written" is a count of `PUT`/`POST` calls and not an inference. It
 * is as strict as the properties need: the Authorization header of every call is
 * kept, so a test can say which token went where.
 */
export const HEAD = "1".repeat(40);
export const BASE_TIP = "b".repeat(40);

export interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: any;
  authorization: string;
}

export interface FakeFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  /** Where a renamed or copied file came from. */
  previous_filename?: string;
}

export class FakeGithub {
  calls: Call[] = [];
  repo: Record<string, unknown> = {
    full_name: "AMD-AGI/demo", private: false, visibility: "public", archived: false, disabled: false, default_branch: "main",
    owner: { login: "AMD-AGI" }, permissions: { push: true, pull: true, admin: false },
    allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true,
  };
  pr: Record<string, any> = {
    number: 7, title: "Fix the thing", body: "Fixes the thing.", state: "open", draft: false, merged: false,
    head: { sha: HEAD, ref: "fix", repo: { full_name: "AMD-AGI/demo" } },
    base: { ref: "main", sha: BASE_TIP, repo: { full_name: "AMD-AGI/demo" } },
    user: { login: "alice" }, author_association: "MEMBER", additions: 3, deletions: 1, changed_files: 1,
    html_url: "https://github.com/AMD-AGI/demo/pull/7",
  };
  files: FakeFile[] = [
    { filename: "src/app.ts", status: "modified", additions: 3, deletions: 1, patch: "@@ -1,4 +1,6 @@\n a\n-b\n+b2\n+c\n+d\n e\n f" },
  ];
  checkRuns: Array<{ name: string; status: string; conclusion: string | null; id?: number; app?: { id?: number; slug?: string }; check_suite?: { id: number } }> = [{ name: "test", status: "completed", conclusion: "success" }];
  /**
   * `GET /actions/runs?head_sha=`: the workflow runs on a commit, each naming its check suite and its workflow. A run GitHub holds until
   * someone with write access approves it has `conclusion: "action_required"` (and the `event` of a pull request); `?status=` matches a run's
   * status or its conclusion, as GitHub's does. `POST /actions/runs/{id}/approve` starts a held run.
   */
  workflowRuns: Array<{
    id: number; workflow_id: number; check_suite_id: number; head_sha?: string; head_branch?: string; head_repository?: { full_name: string } | null;
    /** Empty for a fork's pull request, as GitHub gives it. */
    pull_requests?: Array<{ number: number }>;
    name?: string; event?: string; status?: string; conclusion?: string | null;
  }> = [];
  /** GitHub answers with the runs of other commits as well (a test of what is approved when the filter is not kept). */
  workflowRunsIgnoreHead = false;
  statuses: Array<{ context: string; state: string }> = [];
  rules: unknown = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }] } }];
  rulesStatus = 200;
  /** `GET /branches/{branch}`: the classic branch protection, here requiring no check (as both public repositories this serves have it). */
  branch: unknown = { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } } };
  branchStatus = 200;
  graphql: Record<string, any> = {
    id: "PR_kwDOdemo7", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", reviewDecision: "APPROVED", headRefOid: HEAD, isMergeQueueEnabled: false,
    isInMergeQueue: false, mergeQueueEntry: null,
    reviewThreads: { totalCount: 0, nodes: [] },
  };
  /** What the next GraphQL calls answer, one entry each and in order, each laid over `graphql`; once used up, `graphql` itself. */
  graphqlQueue: Array<Record<string, any>> = [];
  reviews: Array<Record<string, any>> = [];
  issueComments: Array<Record<string, any>> = [];
  reviewComments: Array<Record<string, any>> = [];
  /** path -> file text, read through the contents API. */
  contents: Record<string, string> = {};
  /** directory path -> entries. */
  dirs: Record<string, Array<{ name: string; type: string }>> = {};
  mergeStatus = 200;
  /** What the next merges answer, in order, before `mergeStatus` takes over: a test of a refusal GitHub gives only once or twice. */
  mergeAnswers: Array<{ status: number; message: string; headers?: Record<string, string> }> = [];
  /** What the `enqueuePullRequest` mutation answers with when it goes through: the entry GitHub returns, or null for an answer without one. */
  enqueueEntry: Record<string, any> | null = { id: "MQE_kwDOdemo1", position: 3, state: "QUEUED" };
  /** A GraphQL error message for the mutation (the answer is 200 with `errors`), as GitHub gives when it refuses to queue; null to let it through. */
  enqueueRefusal: string | null = null;
  /** Runs when the mutation arrives, before GitHub looks at the head it names: a test moves the pull request's head here. */
  onEnqueue: () => void = () => {};
  /** Runs after a review is posted, so a test can make an approval turn the merge state CLEAN. */
  onReview: (review: Record<string, any>) => void = () => {};
  /** Errors by path prefix, for a test of how failures read. */
  fail: Record<string, { status: number; message: string; method?: string; headers?: Record<string, string> }> = {};
  /** Requests that get no answer at all (the connection drops), by path prefix and method. */
  networkFail: Array<{ prefix: string; method?: string }> = [];
  /** Hold every request until released, for a test of concurrency. */
  gate: Promise<void> | null = null;

  /**
   * The review threads as GitHub keeps them, which a posted review with inline comments adds to (one per comment, begun in that review): what
   * a review item reads back to record its findings (`reviewThreads ... pullRequestReview`), a thread looked up by id (`node(id:`), and one
   * resolved (`resolveReviewThread`). Apart from `graphql.reviewThreads`, which is what the merge gates read.
   */
  threads: Array<{ id: string; isResolved: boolean; path: string; line: number; reviewId: number; author: string; pr: number; repo: string }> = [];
  /** `old...new` -> what `GET /compare/old...new` answers; a pair not named here is 404 (the old head is gone, as after a force push). */
  compares: Record<string, { status: string; files: FakeFile[]; commits?: Array<{ sha: string; parents: Array<{ sha: string }> }> }> = {};
  /** Make the read of a posted review's threads fail, for a test that the review is posted all the same. */
  threadsReadFails = false;

  /** The mutations that resolve a review thread, among the GraphQL calls. */
  get resolves(): Call[] { return this.calls.filter((c) => c.path === "/graphql" && /resolveReviewThread/.test(String(c.body?.query ?? ""))); }

  /** The mutations that put a pull request in the merge queue, among the GraphQL calls. */
  get enqueues(): Call[] { return this.calls.filter((c) => c.path === "/graphql" && /enqueuePullRequest/.test(String(c.body?.query ?? ""))); }
  /** Other open pull requests by their head (`owner:branch`), as `GET /pulls?head=` lists them. */
  otherPulls: Array<{ number: number; head: string }> = [];
  /** The workflow runs approved, in order (`POST /actions/runs/{id}/approve`). */
  get approvals(): Call[] { return this.calls.filter((c) => c.method === "POST" && /\/actions\/runs\/\d+\/approve$/.test(c.path)); }
  /** Every request that changes something: a review, a merge, or a pull request put in the merge queue (the other GraphQL calls only read). */
  get writes(): Call[] { return this.calls.filter((c) => (c.method !== "GET" && c.path !== "/graphql") || this.enqueues.includes(c) || this.resolves.includes(c)); }
  count(pattern: RegExp, method?: string): number {
    return this.calls.filter((c) => pattern.test(c.path) && (!method || c.method === method)).length;
  }

  fetch = async (input: URL | string | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = init.headers as Record<string, string>;
    const call: Call = {
      method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: init.body ? JSON.parse(String(init.body)) : undefined,
      authorization: headers.Authorization ?? "",
    };
    this.calls.push(call);
    if (this.gate) await this.gate;
    const json = (status: number, body: unknown, extra: Record<string, string> = {}): Response =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-github-request-id": `REQ-${this.calls.length}`, ...extra } });
    if (this.networkFail.some((f) => call.path.startsWith(f.prefix) && (!f.method || f.method === method))) throw new TypeError("fetch failed");
    for (const [prefix, f] of Object.entries(this.fail)) {
      if (call.path.startsWith(prefix) && (!f.method || f.method === method)) return json(f.status, { message: f.message }, f.headers ?? {});
    }
    const p = call.path;
    if (p === "/graphql" && this.enqueues.includes(call)) {
      this.onEnqueue();
      const refusal = this.enqueueRefusal
        ?? (call.body.variables?.head !== this.graphql.headRefOid ? "Head branch was modified. Review the latest changes and try again." : null);
      if (refusal) return json(200, { data: { enqueuePullRequest: null }, errors: [{ type: "UNPROCESSABLE", path: ["enqueuePullRequest"], message: refusal }] });
      if (this.enqueueEntry) Object.assign(this.graphql, { isInMergeQueue: true, mergeQueueEntry: this.enqueueEntry });
      return json(200, { data: { enqueuePullRequest: { mergeQueueEntry: this.enqueueEntry } } });
    }
    const query = String(call.body?.query ?? "");
    if (p === "/graphql" && /resolveReviewThread/.test(query)) {
      const t = this.threads.find((x) => x.id === call.body.variables?.id);
      if (!t) return json(200, { data: { resolveReviewThread: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }] });
      t.isResolved = true;
      return json(200, { data: { resolveReviewThread: { thread: { id: t.id, isResolved: true } } } });
    }
    if (p === "/graphql" && /node\(id:/.test(query)) {
      const t = this.threads.find((x) => x.id === call.body.variables?.id);
      return json(200, { data: { node: t ? {
        id: t.id, isResolved: t.isResolved, pullRequest: { number: t.pr, repository: { nameWithOwner: t.repo } }, comments: { nodes: [{ author: { login: t.author } }] },
      } : null } });
    }
    if (p === "/graphql" && /pullRequestReview\{databaseId\}/.test(query)) {
      if (this.threadsReadFails) return json(502, { message: "Bad Gateway" });
      const nodes = this.threads.map((t) => ({ id: t.id, isResolved: t.isResolved, path: t.path, line: t.line, comments: { nodes: [{ pullRequestReview: { databaseId: t.reviewId } }] } }));
      return json(200, { data: { repository: { pullRequest: { reviewThreads: { nodes } } } } });
    }
    if (p === "/graphql") {
      // The repository as the REST answer above describes it, in GraphQL's names, and its pull request: the head is the REST one's.
      const r = this.repo;
      const repository = {
        owner: r.owner, isPrivate: r.private, visibility: typeof r.visibility === "string" ? r.visibility.toUpperCase() : undefined,
        isArchived: r.archived, isDisabled: r.disabled,
      };
      const pull = /isArchived/.test(String(call.body?.query ?? "")) ? { headRefOid: this.pr.head?.sha, baseRefName: this.pr.base?.ref, baseRefOid: this.pr.base?.sha } : { ...this.graphql, ...(this.graphqlQueue.shift() ?? {}) };
      return json(200, { data: { repository: { ...repository, pullRequest: pull } } });
    }
    if (/^\/repos\/[^/]+\/[^/]+$/.test(p)) return json(200, this.repo);
    if (/^\/repos\/[^/]+\/[^/]+\/pulls$/.test(p) && method === "GET") {
      const h = call.query.head ?? "";
      const head = this.pr.head as { ref?: string; repo?: { full_name?: string } | null };
      const own = h === `${String(head.repo?.full_name ?? "").split("/")[0]}:${head.ref}` ? [this.pr] : [];
      return json(200, [...own, ...this.otherPulls.filter((o) => o.head === h && (call.query.state ?? "open") === "open")].map((o) => ({ number: o.number })));
    }
    if (/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(p)) return json(200, this.pr);
    if (/\/pulls\/\d+\/files$/.test(p)) {
      const per = Number(call.query.per_page ?? 30);
      const page = Number(call.query.page ?? 1);
      return json(200, this.files.slice((page - 1) * per, page * per));
    }
    if (/\/commits\/[0-9a-f]{40}\/check-runs$/.test(p)) {
      const per = Number(call.query.per_page ?? 30);
      const page = Number(call.query.page ?? 1);
      return json(200, { total_count: this.checkRuns.length, check_runs: this.checkRuns.slice((page - 1) * per, page * per) });
    }
    if (/^\/repos\/[^/]+\/[^/]+\/actions\/runs$/.test(p)) {
      const wanted = call.query.status;
      const runs = this.workflowRuns
        .filter((w) => this.workflowRunsIgnoreHead || w.head_sha === undefined || w.head_sha === call.query.head_sha)
        .filter((w) => wanted === undefined || w.status === wanted || w.conclusion === wanted);
      const per = Number(call.query.per_page ?? 30);
      const page = Number(call.query.page ?? 1);
      return json(200, { total_count: runs.length, workflow_runs: runs.slice((page - 1) * per, page * per) });
    }
    const approve = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/approve$/.exec(p);
    if (approve && method === "POST") {
      const run = this.workflowRuns.find((w) => String(w.id) === approve[1]);
      if (!run || run.conclusion !== "action_required") return json(404, { message: "Not Found" });
      Object.assign(run, { status: "queued", conclusion: null });
      return json(201, {});
    }
    if (/\/commits\/[0-9a-f]{40}\/status$/.test(p)) return json(200, { total_count: this.statuses.length, state: "success", statuses: this.statuses });
    if (/^\/repos\/[^/]+\/[^/]+\/branches\/[^/]+$/.test(p)) return this.branchStatus === 200 ? json(200, this.branch) : json(this.branchStatus, { message: "nope" });
    if (/\/rules\/branches\//.test(p)) return this.rulesStatus === 200 ? json(200, this.rules) : json(this.rulesStatus, { message: "nope" });
    if (/\/issues\/\d+\/comments$/.test(p)) return json(200, this.issueComments);
    if (/\/pulls\/\d+\/comments$/.test(p)) return json(200, this.reviewComments);
    const oneReview = /\/pulls\/\d+\/reviews\/(\d+)$/.exec(p);
    if (oneReview && method === "GET") {
      const r = this.reviews.find((x) => String(x.id) === oneReview[1]);
      return r ? json(200, r) : json(404, { message: "Not Found" });
    }
    if (/\/pulls\/\d+\/reviews$/.test(p)) {
      if (method === "GET") {
        const per = Number(call.query.per_page ?? 30);
        const page = Number(call.query.page ?? 1);
        return json(200, this.reviews.slice((page - 1) * per, page * per));
      }
      const review = { id: 900 + this.reviews.length, state: call.body.event === "APPROVE" ? "APPROVED" : "COMMENTED", user: { login: "bob" }, commit_id: call.body.commit_id, body: call.body.body, html_url: "https://github.com/AMD-AGI/demo/pull/7#pullrequestreview-1", event: call.body.event };
      this.reviews.push(review);
      for (const c of (call.body.comments ?? []) as Array<{ path: string; line: number }>) {
        this.threads.push({ id: `PRRT_${this.threads.length + 1}`, isResolved: false, path: c.path, line: c.line, reviewId: review.id, author: "bob", pr: Number(this.pr.number), repo: String(this.repo.full_name) });
      }
      this.onReview(review);
      return json(200, review);
    }
    if (/\/pulls\/\d+\/merge$/.test(p) && method === "PUT") {
      const next = this.mergeAnswers.shift();
      if (next) return next.status === 200 ? json(200, { sha: "m".repeat(40), merged: true, message: "Pull Request successfully merged" }) : json(next.status, { message: next.message }, next.headers);
      if (this.mergeStatus !== 200) return json(this.mergeStatus, { message: this.mergeStatus === 409 ? "Head branch was modified" : "Not mergeable" });
      return json(200, { sha: "m".repeat(40), merged: true, message: "Pull Request successfully merged" });
    }
    const compare = /\/compare\/([0-9a-f]{40}\.\.\.[0-9a-f]{40})$/.exec(p);
    if (compare) {
      const answer = this.compares[compare[1] as string];
      return answer ? json(200, { status: answer.status, files: answer.files, commits: answer.commits ?? [] }) : json(404, { message: "Not Found" });
    }
    if (/\/git\/ref\/heads\/(.+)$/.test(p)) return json(200, { object: { sha: BASE_TIP } });
    const tree = /\/git\/trees\/([0-9a-f]{40})$/.exec(p);
    if (tree) {
      this.treeReads.push({ sha: tree[1] as string, recursive: call.query.recursive ?? "" });
      return json(200, { sha: tree[1], truncated: false, tree: [], ...this.trees[tree[1] as string] });
    }
    const contents = /\/contents\/(.+)$/.exec(p);
    if (contents) {
      const path = decodeURIComponent(contents[1] as string);
      // Contents are read at the base tip or the base branch, never at the head.
      this.contentRefs.push(call.query.ref ?? "");
      if (this.dirs[path]) return json(200, this.dirs[path]);
      // A symlink to a file answers with the file it points at, under that file's own path, as GitHub does.
      const target = this.symlinks[path] ?? path;
      if (target in this.contents) {
        const text = this.contents[target] as string;
        return json(200, { type: "file", path: target, encoding: "base64", content: Buffer.from(text).toString("base64"), size: text.length });
      }
      return json(404, { message: "Not Found" });
    }
    return json(404, { message: `unhandled ${method} ${p}` });
  };

  contentRefs: string[] = [];
  /** commit sha -> its recursive tree, as `GET /git/trees/{sha}?recursive=1` answers it; a commit not named here has an empty tree. */
  trees: Record<string, { truncated?: boolean; tree?: Array<{ path: string; type: string; mode?: string; sha: string }> }> = {};
  treeReads: Array<{ sha: string; recursive: string }> = [];
  /** path -> the path a symlink there points at. */
  symlinks: Record<string, string> = {};
}
