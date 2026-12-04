// GraphQL documents. Repos are batched into one request with aliases
// (r0, r1, ...) so N scoped repositories cost a single round-trip.

/** Every query also reads the token's GraphQL budget, so clients can back off. */
export const RATE_LIMIT_FIELDS = "rateLimit { remaining limit resetAt }";

export const VIEWER_QUERY = /* GraphQL */ `
  query Viewer {
    viewer { login avatarUrl name }
    ${RATE_LIMIT_FIELDS}
  }
`;

export const PR_FIELDS = /* GraphQL */ `
  fragment JetwallPr on PullRequest {
    id number title url isDraft mergeable mergeStateStatus reviewDecision
    createdAt updatedAt mergedAt additions deletions headRefName baseRefName
    author { login avatarUrl ... on User { email } }
    reviewRequests(first: 20) {
      nodes {
        requestedReviewer {
          __typename
          ... on User { login }
          ... on Team { slug organization { login } }
        }
      }
    }
    reviews(last: 40) {
      nodes { author { login } state submittedAt commit { oid } }
    }
    commits(last: 1) {
      nodes { commit { oid committedDate statusCheckRollup { state } } }
    }
    reviewThreads(first: 40) {
      nodes {
        id isResolved isOutdated path
        comments(first: 25) {
          nodes { author { login } createdAt body path url }
        }
      }
    }
    mergeQueueEntry { position state estimatedTimeToMerge enqueuedAt }
    timelineItems(last: 3, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
      nodes { ... on RemovedFromMergeQueueEvent { createdAt reason } }
    }
  }
`;

export function buildPullsQuery(repoCount: number): string {
  const vars = Array.from({ length: repoCount }, (_, i) => `$o${i}: String!, $n${i}: String!`).join(", ");
  const blocks = Array.from(
    { length: repoCount },
    (_, i) => `
    r${i}: repository(owner: $o${i}, name: $n${i}) {
      nameWithOwner
      pullRequests(states: OPEN, first: 40, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes { ...JetwallPr }
      }
      merged: pullRequests(states: MERGED, first: 10, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes { ...JetwallPr }
      }
    }`,
  ).join("\n");
  return `query ScopedPulls(${vars}) {${blocks}\n    ${RATE_LIMIT_FIELDS}\n}\n${PR_FIELDS}`;
}

export function buildTeamsQuery(orgCount: number): string {
  const vars = ["$login: String!", ...Array.from({ length: orgCount }, (_, i) => `$org${i}: String!`)].join(", ");
  const blocks = Array.from(
    { length: orgCount },
    (_, i) => `
    t${i}: organization(login: $org${i}) {
      login
      teams(first: 100, userLogins: [$login]) { nodes { slug } }
    }`,
  ).join("\n");
  return `query ViewerTeams(${vars}) {${blocks}\n}`;
}

export function buildQueuesQuery(repoCount: number): string {
  const vars = Array.from({ length: repoCount }, (_, i) => `$o${i}: String!, $n${i}: String!`).join(", ");
  const blocks = Array.from(
    { length: repoCount },
    (_, i) => `
    r${i}: repository(owner: $o${i}, name: $n${i}) {
      nameWithOwner
      defaultBranchRef { name }
      mergeQueue {
        id url
        configuration { mergeMethod maximumEntriesToBuild minimumEntriesToMerge checkResponseTimeout }
        entries(first: 50) {
          nodes {
            id position state enqueuedAt estimatedTimeToMerge solo
            enqueuer { login }
            headCommit { oid statusCheckRollup { state } }
            pullRequest {
              id number title url headRefName additions deletions
              author { login avatarUrl }
            }
          }
        }
      }
    }`,
  ).join("\n");
  return `query RepoMergeQueues(${vars}) {${blocks}\n    ${RATE_LIMIT_FIELDS}\n}`;
}

export const MERGED_HISTORY_QUERY = /* GraphQL */ `
  query MergedHistory($q: String!, $after: String) {
    search(query: $q, type: ISSUE, first: 50, after: $after) {
      issueCount
      pageInfo { hasNextPage endCursor }
      nodes {
        ... on PullRequest {
          id number title url createdAt mergedAt additions deletions
          repository { nameWithOwner }
          author { login }
          reviews(first: 40) {
            nodes { author { login } submittedAt state comments { totalCount } }
          }
          timelineItems(last: 10, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, READY_FOR_REVIEW_EVENT]) {
            nodes {
              __typename
              ... on AddedToMergeQueueEvent { createdAt }
              ... on ReadyForReviewEvent { createdAt }
            }
          }
        }
      }
    }
  }
`;

export const ENQUEUE_MUTATION = /* GraphQL */ `
  mutation Enqueue($id: ID!) {
    enqueuePullRequest(input: { pullRequestId: $id }) {
      mergeQueueEntry { position state }
    }
  }
`;

export const DEQUEUE_MUTATION = /* GraphQL */ `
  mutation Dequeue($id: ID!) {
    dequeuePullRequest(input: { id: $id }) {
      mergeQueueEntry { id }
    }
  }
`;

export const MERGE_MUTATION = /* GraphQL */ `
  mutation Merge($id: ID!, $method: PullRequestMergeMethod!) {
    mergePullRequest(input: { pullRequestId: $id, mergeMethod: $method }) {
      pullRequest { number merged }
    }
  }
`;

export const READY_FOR_REVIEW_MUTATION = /* GraphQL */ `
  mutation ReadyForReview($id: ID!) {
    markPullRequestReadyForReview(input: { pullRequestId: $id }) {
      pullRequest { number isDraft }
    }
  }
`;

export const CONVERT_TO_DRAFT_MUTATION = /* GraphQL */ `
  mutation ConvertToDraft($id: ID!) {
    convertPullRequestToDraft(input: { pullRequestId: $id }) {
      pullRequest { number isDraft }
    }
  }
`;

export const TEAM_MEMBERS_QUERY = /* GraphQL */ `
  query TeamMembers($org: String!, $slug: String!) {
    organization(login: $org) {
      team(slug: $slug) {
        name
        members(first: 100) { nodes { login } }
      }
    }
  }
`;

/** Just enough to check prioritized PRs: who wrote them, where, and whether they're still open. */
export const PULL_STATES_QUERY = /* GraphQL */ `
  query PullStates($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on PullRequest {
        id
        number
        title
        state
        author { login }
        repository { nameWithOwner }
        mergeQueueEntry { position }
      }
    }
  }
`;

/** Repos the signed-in user is actively involved in: open PRs they authored,
 * were asked to review, or were mentioned on, plus recent contributions. */
export const MY_REPOS_QUERY = /* GraphQL */ `
  query MyRepos {
    involved: search(query: "is:pr is:open involves:@me archived:false", type: ISSUE, first: 100) {
      nodes { ... on PullRequest { repository { nameWithOwner } } }
    }
    reviewRequested: search(query: "is:pr is:open review-requested:@me archived:false", type: ISSUE, first: 50) {
      nodes { ... on PullRequest { repository { nameWithOwner } } }
    }
    viewer {
      repositoriesContributedTo(first: 25, contributionTypes: [COMMIT, PULL_REQUEST, PULL_REQUEST_REVIEW], includeUserRepositories: true, orderBy: { field: PUSHED_AT, direction: DESC }) {
        nodes { nameWithOwner isArchived }
      }
    }
  }
`;

/**
 * Incremental refresh, step 1: which PRs in these repos changed since a time.
 * The search string is built by `changedPullsSearches` (lib/github/incremental.ts).
 * No state filter, so PRs that were closed or merged since then show up too.
 */
export const CHANGED_PULLS_QUERY = /* GraphQL */ `
  query ChangedPulls($q: String!, $after: String) {
    search(query: $q, type: ISSUE, first: 100, after: $after) {
      issueCount
      pageInfo { hasNextPage endCursor }
      nodes {
        ... on PullRequest { id number state updatedAt repository { nameWithOwner } }
      }
    }
    ${RATE_LIMIT_FIELDS}
  }
`;

/** Incremental refresh, step 2: full details for just the PRs that changed. */
export const PULL_DETAILS_QUERY = /* GraphQL */ `
  query PullDetails($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on PullRequest { state repository { nameWithOwner } ...JetwallPr }
    }
    ${RATE_LIMIT_FIELDS}
  }
  ${PR_FIELDS}
`;

/**
 * Which of these repos the token can see, and their canonical names. An inaccessible
 * repo comes back null with a NOT_FOUND (or SAML FORBIDDEN) error for its alias.
 */
export function buildAccessQuery(repoCount: number): string {
  const vars = Array.from({ length: repoCount }, (_, i) => `$o${i}: String!, $n${i}: String!`).join(", ");
  const blocks = Array.from({ length: repoCount }, (_, i) => `r${i}: repository(owner: $o${i}, name: $n${i}) { nameWithOwner }`).join("\n    ");
  return /* GraphQL */ `
  query RepoAccess(${vars}) {
    ${blocks}
    ${RATE_LIMIT_FIELDS}
  }`;
}
