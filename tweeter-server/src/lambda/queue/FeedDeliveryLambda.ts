// AI-assisted: see AI-ATTRIBUTION.md
import { setTimeout as delay } from "node:timers/promises";
import { getAWSDependencies } from "../config/getAWSDependencies";
import { deliver, parseDelivery, processQueue, type QueueEvent } from "../../model/queue/FeedDelivery";
import { feedWriteUnits } from "../../model/dao/dynamodb/DynamoDBStatusStore";
import type { StoredStatus } from "../../model/dao/DAOModels";

/** Upper bound: DynamoDB wire JSON includes more bytes than stored item size. */
export function deliveryDelay(recipients: readonly string[], status: StoredStatus, capacity: number): number {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) throw new Error("Feed WCU must be between 1 and 100.");
  const units = recipients.reduce((sum, owner) => sum + feedWriteUnits(status, owner), 0);
  // Each of two FIFO message groups gets half the budget, with 2% headroom.
  return Math.ceil(units * 1000 / (capacity * 0.49));
}

export async function handler(event: QueueEvent) {
  const capacity = Number(process.env.FEED_WRITE_CAPACITY);
  const feeds = getAWSDependencies().factory.createFeedDAO();
  return processQueue(event, async (body) => {
    const job = parseDelivery(body);
    // Queue jobs amortize scheduling overhead; DynamoDB writes remain capped
    // at 25 recipients per interval throughout the invocation.
    for (let start = 0; start < job.recipients.length; start += 25) {
      const chunk = { status: job.status, recipients: job.recipients.slice(start, start + 25) };
      const pacing = deliveryDelay(chunk.recipients, chunk.status, capacity);
      const started = performance.now();
      try {
        await deliver(chunk, feeds);
        console.log(JSON.stringify({ event: "FeedBatchDelivered", statusId: chunk.status.statusId,
          recipients: chunk.recipients, deliveredAt: Date.now(), postedAt: chunk.status.timestamp }));
      }
      finally { await delay(Math.max(0, pacing - (performance.now() - started))); }
    }
  });
}
