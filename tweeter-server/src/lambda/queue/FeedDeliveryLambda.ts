// AI-assisted: see AI-ATTRIBUTION.md
import { setTimeout as delay } from "node:timers/promises";
import { marshall } from "@aws-sdk/util-dynamodb";
import { getAWSDependencies } from "../config/getAWSDependencies";
import { deliver, parseDelivery, processQueue, type QueueEvent } from "../../model/queue/FeedDelivery";
import { statusItem } from "../../model/dao/dynamodb/DynamoDBStatusStore";
import type { StoredStatus } from "../../model/dao/DAOModels";

/** Upper bound: DynamoDB wire JSON includes more bytes than stored item size. */
export function deliveryDelay(recipients: readonly string[], status: StoredStatus, capacity: number): number {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) throw new Error("Feed WCU must be between 1 and 100.");
  const units = recipients.reduce((sum, owner) => sum + Math.ceil(
    Buffer.byteLength(JSON.stringify(marshall(statusItem(status, "ownerAlias", owner)))) / 1024), 0);
  // Each of two FIFO message groups gets half the budget, with 2% headroom.
  return Math.ceil(units * 1000 / (capacity * 0.49));
}

export async function handler(event: QueueEvent) {
  const capacity = Number(process.env.FEED_WRITE_CAPACITY);
  const feeds = getAWSDependencies().factory.createFeedDAO();
  return processQueue(event, async (body) => {
    const job = parseDelivery(body);
    const pacing = deliveryDelay(job.recipients, job.status, capacity);
    // Delay after writing and before acknowledging, retaining the FIFO group
    // lock across invocations. Retries can only reduce the effective write rate.
    try {
      await deliver(job, feeds);
      console.log(JSON.stringify({ event: "FeedBatchDelivered", statusId: job.status.statusId,
        recipients: job.recipients, deliveredAt: Date.now(), postedAt: job.status.timestamp }));
    }
    finally { await delay(pacing); }
  });
}
