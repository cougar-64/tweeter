// AI-assisted: see AI-ATTRIBUTION.md
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { parseStatus } from "../../model/queue/FeedDelivery";

const client = new SQSClient({});
interface StreamEvent {
  Records: { eventName?: string; dynamodb?: { SequenceNumber?: string; NewImage?: Record<string, AttributeValue> } }[];
}

export async function handler(event: StreamEvent) {
  const queueUrl = process.env.POST_STATUS_QUEUE_URL;
  if (!queueUrl) throw new Error("POST_STATUS_QUEUE_URL is required.");
  for (const record of event.Records) {
    if (record.eventName !== "INSERT") continue;
    const sequence = record.dynamodb?.SequenceNumber;
    if (!sequence) throw new Error("Missing stream sequence number.");
    try {
      const row = unmarshall(record.dynamodb!.NewImage ?? {});
      const { statusId, timestamp, status } = parseStatus(row);
      await client.send(new SendMessageCommand({
        QueueUrl: queueUrl, MessageBody: JSON.stringify({ statusId, timestamp, status }),
      }));
    } catch (error) {
      console.error("Story dispatch failed", { sequence, error });
      // Streams checkpoint at the earliest failed sequence, replaying later rows.
      return { batchItemFailures: [{ itemIdentifier: sequence }] };
    }
  }
  return { batchItemFailures: [] };
}
