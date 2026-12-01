// AI-assisted: see AI-ATTRIBUTION.md
import { SQSClient } from "@aws-sdk/client-sqs";
import { getAWSDependencies } from "../config/getAWSDependencies";
import { fanOut, parseStatus, processQueue, type QueueEvent } from "../../model/queue/FeedDelivery";
import { SQSDeliveryPublisher } from "../../model/queue/SQSDeliveryPublisher";

const client = new SQSClient({});

export async function handler(event: QueueEvent) {
  const queueUrl = process.env.FEED_DELIVERY_QUEUE_URL;
  if (!queueUrl) throw new Error("FEED_DELIVERY_QUEUE_URL is required.");
  const follows = getAWSDependencies().factory.createFollowDAO();
  const publisher = new SQSDeliveryPublisher(client, queueUrl);
  return processQueue(event, (body) => fanOut(parseStatus(body), follows, publisher));
}
