const BASE_URL = "https://api.github.com";
const GRAPHQL_URL = "https://api.github.com/graphql";

const parseLinkNext = (header: string | null): string | undefined => {
  if (!header) return undefined;
  const match = header.match(/<([^>]+)>;\s*rel="next"/);
  return match?.[1];
};

type FetchFn = (url: string | URL, init?: RequestInit) => Promise<Response>;

export const createGitHub = (token: string, fetchImpl: FetchFn = fetch) => {
  const baseHeaders: Record<string, string> = {
    "Authorization": `Bearer ${token}`,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  const doFetch = async (method: string, url: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = { ...baseHeaders };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetchImpl(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`${method} ${url} → ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  };

  const graphql = async <T>(query: string, variables: Record<string, unknown>): Promise<T> => {
    const res = await fetchImpl(GRAPHQL_URL, {
      method: "POST",
      headers: { ...baseHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`POST ${GRAPHQL_URL} → ${res.status}: ${text.slice(0, 300)}`);
    }
    const envelope = (await res.json()) as { data: T; errors?: Array<{ message: string }> };
    if (envelope.errors?.length) {
      throw new Error(`GraphQL errors: ${JSON.stringify(envelope.errors).slice(0, 300)}`);
    }
    return envelope.data;
  };

  const getPull = async (repo: string, prNumber: number) => {
    const prRes = await doFetch("GET", `${BASE_URL}/repos/${repo}/pulls/${prNumber}`);
    const pr = (await prRes.json()) as {
      head: { sha: string };
      base: { sha: string; ref: string };
      title: string;
      body: string | null;
      user: { login: string };
      draft: boolean;
    };

    const changedFiles: string[] = [];
    let filesUrl: string | undefined = `${BASE_URL}/repos/${repo}/pulls/${prNumber}/files?per_page=100`;
    while (filesUrl) {
      const filesRes = await doFetch("GET", filesUrl);
      const files = (await filesRes.json()) as Array<{ filename: string }>;
      for (const f of files) changedFiles.push(f.filename);
      filesUrl = parseLinkNext(filesRes.headers.get("Link"));
    }

    return {
      headSha: pr.head.sha,
      baseSha: pr.base.sha,
      baseRef: pr.base.ref,
      title: pr.title,
      body: pr.body ?? "",
      author: pr.user.login,
      isDraft: pr.draft,
      changedFiles,
    };
  };

  // One file at a ref, through the contents API. The review checkout is a
  // depth-50 clone at the PR head, so `main` is not reliably present locally
  // (delegate/worker/entrypoint.ts) and the base ref has to be read from
  // GitHub. A 404 is "no such file at that ref" and returns undefined; anything
  // else throws, because an unreadable file is not the same as an absent one
  // and this helper must not turn a permissions problem into an empty plan.
  const getFileAtRef = async (
    repo: string,
    path: string,
    ref: string,
  ): Promise<{ blobSha: string; text: string } | undefined> => {
    const url = `${BASE_URL}/repos/${repo}/contents/${encodeURI(path)}?ref=${encodeURIComponent(ref)}`;
    const res = await fetchImpl(url, { method: "GET", headers: baseHeaders });
    if (res.status === 404) return undefined;
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GET ${url} → ${res.status}: ${text.slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      sha: string;
      content?: string;
      encoding?: string;
    };
    if (data.encoding !== "base64" || typeof data.content !== "string") {
      throw new Error(`GET ${url} → unsupported contents encoding: ${data.encoding ?? "none"}`);
    }
    return {
      blobSha: data.sha,
      text: Buffer.from(data.content, "base64").toString("utf-8"),
    };
  };

  const getMergeBase = async (repo: string, base: string, head: string): Promise<string> => {
    const res = await doFetch("GET", `${BASE_URL}/repos/${repo}/compare/${base}...${head}`);
    const data = (await res.json()) as { merge_base_commit: { sha: string } };
    return data.merge_base_commit.sha;
  };

  // The PR's changed files on both sides, renames split. Used when gating is on,
  // because GitHub's own files endpoint reports only a rename's destination.

  const postIssueComment = async (repo: string, prNumber: number, body: string): Promise<void> => {
    await doFetch("POST", `${BASE_URL}/repos/${repo}/issues/${prNumber}/comments`, { body });
  };

  const getHeadSha = async (repo: string, prNumber: number): Promise<string> => {
    const res = await doFetch("GET", `${BASE_URL}/repos/${repo}/pulls/${prNumber}`);
    const pr = (await res.json()) as { head: { sha: string } };
    return pr.head.sha;
  };

  const postStatus = async (
    repo: string,
    sha: string,
    status: {
      state: "pending" | "success" | "error" | "failure";
      description: string;
      targetUrl?: string;
    },
  ): Promise<void> => {
    await doFetch("POST", `${BASE_URL}/repos/${repo}/statuses/${sha}`, {
      state: status.state,
      description: status.description,
      target_url: status.targetUrl,
      context: "pr-reviewer",
    });
  };

  const postReview = async (
    repo: string,
    prNumber: number,
    review: {
      commitId: string;
      event: "APPROVE" | "COMMENT";
      body: string;
      comments: Array<{
        path: string;
        line: number;
        side?: "RIGHT";
        start_line?: number;
        start_side?: "RIGHT";
        body: string;
      }>;
    },
  ) => {
    const reviewRes = await doFetch(
      "POST",
      `${BASE_URL}/repos/${repo}/pulls/${prNumber}/reviews`,
      {
        commit_id: review.commitId,
        event: review.event,
        body: review.body,
        comments: review.comments,
      },
    );
    const reviewData = (await reviewRes.json()) as { id: number };
    const reviewId = reviewData.id;

    // /reviews/{id}/comments returns the legacy shape with no `line`, so the
    // PR-wide comments endpoint is the one that can be matched to findings.
    const rawComments: Array<{
      id: number;
      path: string;
      line: number | null;
      original_line: number | null;
      pull_request_review_id: number | null;
    }> = [];
    let commentsUrl: string | undefined =
      `${BASE_URL}/repos/${repo}/pulls/${prNumber}/comments?per_page=100`;
    while (commentsUrl) {
      const commentsRes = await doFetch("GET", commentsUrl);
      const page = (await commentsRes.json()) as typeof rawComments;
      for (const c of page) rawComments.push(c);
      commentsUrl = parseLinkNext(commentsRes.headers.get("Link"));
    }

    return {
      reviewId,
      comments: rawComments
        .filter((c) => c.pull_request_review_id === reviewId)
        .map((c) => ({ id: c.id, path: c.path, line: c.line ?? c.original_line })),
    };
  };

  const dismissReview = async (
    repo: string,
    prNumber: number,
    reviewId: number,
    message: string,
  ): Promise<void> => {
    await doFetch(
      "PUT",
      `${BASE_URL}/repos/${repo}/pulls/${prNumber}/reviews/${reviewId}/dismissals`,
      { message },
    );
  };

  const getReviewState = async (repo: string, prNumber: number, reviewId: number): Promise<string> => {
    const res = await doFetch("GET", `${BASE_URL}/repos/${repo}/pulls/${prNumber}/reviews/${reviewId}`);
    const review = (await res.json()) as { state: string };
    return review.state;
  };

  const listReviewThreads = async (repo: string, prNumber: number) => {
    const [owner, name] = repo.split("/") as [string, string];

    type RawThread = {
      id: string;
      isResolved: boolean;
      isOutdated: boolean;
      comments: {
        nodes: Array<{
          databaseId: number;
          body: string;
          path: string;
          line: number | null;
        }>;
      };
    };

    type PageResponse = {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: RawThread[];
          };
        };
      };
    };

    const query = `
      query($owner: String!, $name: String!, $number: Int!, $after: String) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            reviewThreads(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id isResolved isOutdated
                comments(first: 1) {
                  nodes { databaseId body path line }
                }
              }
            }
          }
        }
      }
    `;

    const threads: Array<{
      id: string;
      isResolved: boolean;
      isOutdated: boolean;
      firstComment: { databaseId: number; body: string; path: string; line: number | null };
    }> = [];

    let after: string | null = null;
    let hasNext = true;

    while (hasNext) {
      const data: PageResponse = await graphql<PageResponse>(query, { owner, name, number: prNumber, after });
      const page: PageResponse["repository"]["pullRequest"]["reviewThreads"] = data.repository.pullRequest.reviewThreads;
      for (const t of page.nodes) {
        const first = t.comments.nodes[0];
        if (first) {
          threads.push({
            id: t.id,
            isResolved: t.isResolved,
            isOutdated: t.isOutdated,
            firstComment: {
              databaseId: first.databaseId,
              body: first.body,
              path: first.path,
              line: first.line,
            },
          });
        }
      }
      hasNext = page.pageInfo.hasNextPage;
      after = page.pageInfo.endCursor;
    }

    return threads;
  };

  const resolveThread = async (threadId: string): Promise<void> => {
    await graphql<unknown>(
      `mutation($threadId: ID!) {
        resolveReviewThread(input: { threadId: $threadId }) { thread { id } }
      }`,
      { threadId },
    );
  };

  const unresolveThread = async (threadId: string): Promise<void> => {
    await graphql<unknown>(
      `mutation($threadId: ID!) {
        unresolveReviewThread(input: { threadId: $threadId }) { thread { id } }
      }`,
      { threadId },
    );
  };

  const findThreadIdByCommentId = (
    threads: Array<{ id: string; firstComment: { databaseId: number } }>,
    commentId: number,
  ): string | undefined =>
    threads.find((t) => t.firstComment.databaseId === commentId)?.id;


  // A PR's whole diff as GitHub renders it, against the merge base. The diff
  // media type returns git's own patch format, so the bundle's diff is what
  // anchoring and promptDiff expect without a local git binary.
  // Every path the PR changes on both sides, with renames split into a delete
  // and an add, so a file moved out of an owned tree still shows its source.
  // GitHub's own files endpoint reports only the destination.
  //
  // Read from the PR's files endpoint, paginated to the last page, rather than
  // from compare: a compare response caps `files` at 300 and its Link header
  // pages commits, not files, so a large PR's list would silently stop at 300
  // and a `docs/` or owned path past the cap would never reach `evaluateGating`.
  // The PR files endpoint reports `previous_filename` and `status`, which is
  // what a rename needs.
  //
  // It has a cap too: GitHub returns at most 3000 files from this endpoint and
  // stops paging there, so a list that reaches the cap may be missing paths.
  // The gate fails closed on a list it cannot trust, so a capped list is a
  // throw rather than a silent truncation: a PR with more than 3000 changed
  // files goes to a human with an error, not to a gate that never saw a
  // `docs/` or owned path.
  const MAX_PR_FILES = 3000;
  const getChangedFilesNoRenames = async (repo: string, prNumber: number): Promise<string[]> => {
    const paths: string[] = [];
    let fileCount = 0;
    let next: string | undefined = `${BASE_URL}/repos/${repo}/pulls/${prNumber}/files?per_page=100`;
    while (next) {
      const res = await fetchImpl(next, {
        method: "GET",
        headers: { ...baseHeaders, Accept: "application/vnd.github+json" },
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`GET ${next} → ${res.status}: ${text.slice(0, 300)}`);
      }
      const page = (await res.json()) as Array<{
        filename: string;
        previous_filename?: string;
        status?: string;
      }>;
      for (const file of page) {
        fileCount += 1;
        if (file.status === "renamed" && file.previous_filename) paths.push(file.previous_filename);
        paths.push(file.filename);
      }
      if (fileCount >= MAX_PR_FILES) {
        throw new Error(
          `the PR has at least ${MAX_PR_FILES} changed files, the most GitHub's files endpoint returns, so the gated path list may be incomplete and cannot be trusted; a human must review it`,
        );
      }
      next = parseLinkNext(res.headers.get("Link"));
    }
    return [...new Set(paths)];
  };

  const getCompareDiff = async (repo: string, base: string, head: string): Promise<string> => {
    const url = `${BASE_URL}/repos/${repo}/compare/${base}...${head}`;
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { ...baseHeaders, Accept: "application/vnd.github.v3.diff" },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GET ${url} → ${res.status}: ${text.slice(0, 300)}`);
    }
    return res.text();
  };

  return {
    getPull,
    getCompareDiff,
    getChangedFilesNoRenames,
    getFileAtRef,
    postIssueComment,
    getMergeBase,
    getHeadSha,
    postStatus,
    postReview,
    dismissReview,
    getReviewState,
    listReviewThreads,
    resolveThread,
    unresolveThread,
    findThreadIdByCommentId,
  };
};
