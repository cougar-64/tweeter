// AI-assisted: see AI-ATTRIBUTION.md
import { SendMessageBatchCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { DeliveryJob, DeliveryPublisher } from "./FeedDelivery";

export class SQSDeliveryPublisher implements DeliveryPublisher {
  public constructor(private readonly client: SQSClient, private readonly queueUrl: string) {}

  public async publish(jobs: readonly DeliveryJob[], firstBatch: number): Promise<void> {
    for (let start = 0; start < jobs.length; start += 10) {
      const result = await this.client.send(new SendMessageBatchCommand({
        QueueUrl: this.queueUrl,
        Entries: jobs.slice(start, start + 10).map((job, index) => ({
          Id: String(start + index),
          MessageBody: JSON.stringify(job),
          // Two FIFO groups bound total write concurrency. No deduplication ID:
          // content-based deduplication handles immediate fanout retries.
          MessageGroupId: String((firstBatch + start + index) % 2),
        })),
      }));
      // A 200 response may still contain failed entries. Retry the source job;
      // previously published chunks are safe to deliver again.
      if (result.Failed?.length) throw new Error(`SQS rejected ${result.Failed.length} delivery batches.`);
    }
  }
}
