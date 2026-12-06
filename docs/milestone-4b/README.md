# Milestone 4B

Milestone 4B is deployed to `tweeter-m3` in `us-east-1`. The 2026-12-03 load test
created 10,001 isolated users, including `@load-passoff20261203-author` with
10,000 followers. Two runs on the final implementation met all three timing
requirements with the feed table provisioned at **100 WCU**:

| Measurement | Fresh-deployment run | Confirmation run | Requirement |
| --- | ---: | ---: | ---: |
| Post request | 0.876 s | 0.938 s | < 1 s |
| Delivery to all 10,000 followers | 107.224 s | 106.464 s | ≤ 120 s |
| Slowest of three sampled feed pages | 0.957 s | 0.267 s | < 1 s |

See [the sanitized results and source hashes](performance-results.json) for the
actual status IDs, individual timings, failed earlier runs, configuration, and
post-test capacity checks. Run 5 began after deployment and before functional-test
calls; run 6 repeated the configuration. A separate full-feed check returned
pages of 10/10/6/0 items in 0.246/0.099/0.108/0.092 seconds, verified all 26 seeded
items and ordering, and confirmed the terminal empty page. All 811 offline tests
and all eight required presenter/posting live tests passed on the final code.
These are measured results under the stated configuration, not guarantees for
every network or concurrent workload.

Posting/feed Lambdas use 2048 MB for CPU, and image SDK/client initialization is
lazy so DynamoDB reads/posts avoid unused S3 work. FIFO delivery uses one job per
invocation; large jobs keep each of two groups active without mixed-group batch
stalls. Earlier one-message/small-job and mixed-batch configurations missed the
120-second deadline; their reports are retained rather than counted as passes.

Testing is complete and queues are empty. Development capacity is restored to
feeds **5 WCU** and FollowersIndex **1 RCU**; users/follows/index writes are back
to 5/2/2 WCU. The tested code and data remain deployed. Before another 10K demo,
raise **FeedWriteCapacity=100 and FollowerIndexReadCapacity=10 together** through
a reviewed stack update, then wait for completion. The performance command
intentionally refuses to run at 5 feed WCU. The existing load manifest is
`milestone4-fixtures/load-passoff20261203.json`; reuse it rather than reseeding the
reserved namespace. The load author uses the existing private fixture password.

The initial December 1 deployment rolled back because reserving two Lambda
executions violated this account's minimum unreserved concurrency. The successful
retry removed that reservation and retained the delivery event-source maximum of
two and two FIFO groups. No tables were replaced or cleared; the API URL remains
unchanged.

The older passoff suite currently passes 74 of 77 checks. Three exact-snapshot
assertions expect the original pristine fixture data, but two manual posts from
2026-11-25 remain in @user1's story and its followers' feeds. A separate read-only
audit checked all fourteen fixture users: all 39 seeded story rows and 182 seeded
feed rows are intact. Actual totals are 41 story rows and 206 feed rows, explained
exactly by those two posts and their copies to twelve followers. The new milestone
tests use isolated accounts and did not alter those fixture snapshots. Preserve
these manual posts; refresh old snapshot expectations before requiring the older
suite to pass in this changed dataset.

## Delivery architecture

```mermaid
flowchart LR
  UI[Post presenter] --> API[Post status Lambda]
  API --> Story[(DynamoDB story)]
  Story --> Stream[DynamoDB INSERT stream]
  Stream --> Dispatch[Story dispatch Lambda]
  Dispatch --> Posts[SQS post queue]
  Posts --> Fanout[Follower fanout Lambda]
  Fanout --> Batches[SQS FIFO delivery queue]
  Batches --> Worker[Feed delivery Lambda]
  Worker --> Feed[(DynamoDB feeds)]
  Feed --> Read[Feed page API]
```

Posting authenticates the caller, loads the authoritative profile, generates
server time/identity, and saves the story. The stream is the durable handoff, so
the request does not enumerate followers or wait for feed writes. A queue outage
between story storage and dispatch is retried from the stream.

Fanout reads aliases from `FollowersIndex` in pages of 1,000 and buffers across
page boundaries. At 100 feed WCU it budgets each queue job for at most 5,000
recipients/write units; larger snapshots get proportionally shorter jobs. The
10K test therefore produces two queue jobs in separate FIFO groups. At lower
capacity the job budget is 25. Delivery accepts one queue message per invocation,
preventing a batch from locking both groups while processing them sequentially.
The publisher supports SQS batches of at most ten messages and checks per-message
failures even on HTTP success. Maximum delivery concurrency remains two.

Within every job, the worker writes and paces chunks of at most **25 recipients**,
so 10,000 followers still require 400 database batches. Owner/post keys make
replays idempotent. Failed or unprocessed writes propagate to the queue retry
path. Both job sizing and pacing use the same conservative encoded-item WCU
estimate. The 5,000-unit job budget uses about 102 seconds at one group's 49-WCU
budget, within the worker's 120-second timeout for this measured workload.

Each group receives 49% of the configured feed WCU budget. Pacing uses a
conservative byte estimate from the actual row encoder and holds the FIFO group
through each pacing interval, counting database request time within that interval. The table parameter rejects values above 100 WCUs. At 100 WCU,
10,000 one-WCU items require about 102 seconds of scheduled write time, leaving
some room for queue, index, and Lambda overhead. Larger items consume additional
WCUs and take longer; measure actual deployed behavior with representative posts.
Posting and page-read latency also require live verification, including cold starts.

The two processing queues each have a dead-letter queue with fourteen-day
retention. Inspect queue age, failed messages, Lambda errors/throttles, and story
stream iterator age during testing. Story stream records expire after 24 hours;
repair dispatch failures before that window closes. For an expired stream event,
reconstruct its public `StoredStatus` from the story and enqueue it to the post
queue. For SQS failures, repair the cause and redrive the relevant dead-letter
queue. Existing status keys make duplicate deliveries safe. Fanout observes the
follower index when processing; concurrent follow/unfollow changes are eventually
consistent. Keep the load-test graph fixed while benchmarking.

See AWS documentation for [stream partial failures](https://docs.aws.amazon.com/lambda/latest/dg/services-ddb-batchfailurereporting.html),
[SQS partial failures](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-errorhandling.html),
and [SQS concurrency](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-scaling.html).

## Reviewable increments

Suggested commits, with an attribution entry included in each:

1. `Deliver status feeds asynchronously through two SQS queues`: server queue
   modules/handlers, story stream, SAM resources, Makefile, SQS dependency,
   posting service, queue tests, and asynchronous posting test expectations.
2. `Verify presenter posting against the persisted story`: exact success message,
   presenter unit expectation, new live presenter test, and `test:milestone4b`.
3. `Add 10K-follower seed and performance verification`: tools, seed failure tests,
   deployment outputs, and this runbook.

Review and commit these in the desired increments. No commit is required to run
the local checks. Submit `AI-ATTRIBUTION.md` to Milestone 4B Documents before passoff.

## Local checks

From the repository root:

```sh
npm run build --workspace tweeter-server
npm test --workspace tweeter-web -- --runInBand
npm run build --workspace tweeter-web
SAM_CLI_TELEMETRY=0 sam validate --lint --template-file template.yaml
SAM_CLI_TELEMETRY=0 sam build --build-in-source --template-file template.yaml
```

Use source builds sequentially; they clean and rebuild the shared workspace.

## Deployment and required integration test

Use the existing `tweeter-m3` stack in `us-east-1`, preserving its data resources
and API URL. Prepare and inspect a change set before applying it. For normal
development, the defaults keep feeds at 5 WCU and the follower index at 1 RCU.
For the 10K passoff, set **both** template parameters as follows:

```sh
sam deploy --template-file .aws-sam/build/template.yaml \
  --stack-name tweeter-m3 --region us-east-1 --profile testUser \
  --resolve-s3 --capabilities CAPABILITY_IAM --no-execute-changeset \
  --parameter-overrides StageName=dev SessionInactivityMinutes=30 FeedWriteCapacity=100 FollowerIndexReadCapacity=10
```

The feed parameter changes both DynamoDB provisioning and worker pacing; change
them together through the template. New resources include three worker Lambdas,
two processing queues, two dead-letter queues, their event mappings and roles,
and the story stream. Existing tables should not be replaced. Wait until all
event mappings are enabled before posting or testing.

After deploying, use the existing ignored `milestone4-fixtures/live-config.json`
or explicitly set `TWEETER_API_BASE_URL`, `TWEETER_FIXTURE_PATH`, and
`TWEETER_TEST_PASSWORD` together, as described in the main README. Then run:

```sh
npm run test:milestone4b --workspace tweeter-web
```

`PostPresenter.test.ts` creates an isolated account, logs out its registration
session, logs in through the real facade, and posts through `submitPost`. A
ts-mockito view mock verifies `Successfully Posted!`; a presenter spy injects the
real service/facade. The test reads the real story immediately and verifies the
text, full author profile, server timestamp, server ID, and appended item count.
Sessions are revoked afterward. The test leaves its new account, image, and post
in AWS; baseline read-only fixtures are preserved. The existing posting integration
suite now allows asynchronous delivery for up to 120 seconds.

## Populate 10,000 followers

This seed uses a dedicated namespace and preserves `@user1`–`@user14`. The default
creates **10,001 users**, including an author with **10,000 followers**. Followers
have empty image URLs and unknown random passwords stored as bcrypt hashes; the
author uses `TWEETER_TEST_PASSWORD`. The script stores no plaintext password or
session and writes a public manifest to a new, exclusive output path.

Preview without AWS calls:

```sh
npm run seed:load --workspace tweeter-server -- --namespace milestone4b --temporary-wcu 200
```

For the actual run, set `AWS_REGION`, `USERS_TABLE_NAME`, `FOLLOWS_TABLE_NAME`,
`TWEETER_TEST_PASSWORD`, and your normal AWS credential provider. Obtain table
names from stack outputs. Then:

```sh
mkdir -p milestone4-fixtures
npm run seed:load --workspace tweeter-server -- \
  --namespace milestone4b --write --temporary-wcu 200 \
  --output milestone4-fixtures/load-milestone4b.json
```

The optional capacity flag temporarily changes the users/follows tables and follow
index to 200 WCU, retaining their original RCUs. It never changes feed capacity.
Original settings are persisted in the manifest before capacity changes, and
restoration is attempted for every changed table in `finally`, including errors.
After interruption or restoration failure, use `originalCapacity` to restore
settings manually. DynamoDB may restrict repeated capacity decreases.

User creation uses conditional writes to protect existing accounts. Follows use
25-item batches with retries for unprocessed items. The namespace is reserved by
conditionally creating its author; reruns refuse an existing author. Failed seeds
retain an incomplete manifest and partial test data. Counts become authoritative
when the seed completes; do not test or use partially seeded accounts. A failure
does not delete existing data or automatically reset a namespace. Review any
partial namespace cleanup before retrying. Keep its aliases exclusive to this
script while seeding. IAM needs table describe/update, users PutItem/UpdateItem,
and follows BatchWriteItem permissions.

## Measure the three latency requirements

After deployment with feed WCU 100 and follower-index RCU 10, set these additional
variables from stack outputs:

| Environment variable | Value |
| --- | --- |
| `TWEETER_LOAD_MANIFEST` | Completed load manifest path |
| `TWEETER_API_BASE_URL` | `ApiBaseUrl` output |
| `FEEDS_TABLE_NAME` | `FeedsTableName` output |
| `FEED_DELIVERY_LOG_GROUP` | `FeedDeliveryLogGroupName` output |

Keep the seed's AWS region, users/follows table settings, and author password.
The AWS CLI must be installed with permission for `logs:FilterLogEvents`; SDK
reads also require `DescribeTable` and follower-index `Query`. Select the same
AWS profile for both (for example, with `AWS_PROFILE`). Run when earlier queue
work has drained and no one is changing the test graph:

```sh
npm run test:performance --workspace tweeter-server
```

The checker confirms the complete follower index first, logs in the load author,
posts unique text, and reads its server identity from the story. Delivery workers
emit each recipient and completion time only after DynamoDB confirms all writes.
The checker requires receipts for every expected alias within 120 seconds of
the request start and checks three actual public feed pages and status details.
It times posting and sampled feed pages from the caller's perspective, requiring
each to take less than one second. Logs may arrive later than writes, so it waits
for ingestion and compares recorded completion times. Keep the local clock
synchronized with AWS. Missing receipts, wrong contents, or exceeded thresholds
produce a failing exit code; the JSON report is evidence, not a guaranteed result.
The tool waits up to five minutes for completion/log ingestion while still
requiring recorded delivery within 120 seconds. Repeat to cover warm and cold
invocations; sampled reads do not prove every feed
page under every concurrent workload.

After passoff, drain both processing queues and restore `FeedWriteCapacity=5`
and `FollowerIndexReadCapacity=1` through a reviewed stack update. Check that the
seed restored users/follows WCU and that all dead-letter queues are empty. Keep
the performance output and attribution log for passoff.
