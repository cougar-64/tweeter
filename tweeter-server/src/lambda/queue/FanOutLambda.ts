// AI-assisted: see AI-ATTRIBUTION.md
import { SQSClient } from "@aws-sdk/client-sqs";
import { getAWSDependencies } from "../config/getAWSDependencies";
import { fanOut, parseStatus, processQueue, type QueueEvent } from "../../model/queue/FeedDelivery";
import { SQSDeliveryPublisher } from "../../model/queue/SQSDeliveryPublisher";
import { feedWriteUnits } from "../../model/dao/dynamodb/DynamoDBStatusStore";

const client = new SQSClient({});

export async function handler(event: QueueEvent) {
  const queueUrl = process.env.FEED_DELIVERY_QUEUE_URL;
  if (!queueUrl) throw new Error("FEED_DELIVERY_QUEUE_URL is required.");
  const follows = getAWSDependencies().factory.createFollowDAO();
  const publisher = new SQSDeliveryPublisher(client, queueUrl);
  // Larger jobs amortize FIFO handoffs; delivery still paces each 25-item write.
  // Keep short jobs at development capacity so they fit the worker timeout.
  const recipientsPerJob = Number(process.env.FEED_WRITE_CAPACITY) === 100 ? 5000 : 25;
  return processQueue(event, (body) => {
    const status = parseStatus(body);
    return fanOut(status, follows, publisher, recipientsPerJob, (alias) => feedWriteUnits(status, alias));
  });
}
