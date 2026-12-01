// AI-assisted: see AI-ATTRIBUTION.md
import { Status, User, isStatusId } from "tweeter-shared";
import { randomUUID } from "node:crypto";
import type { DAOFactory } from "../dao/DAOFactory";
import type { StoredStatus } from "../dao/DAOModels";
import type { AuthorizationService } from "./AuthorizationService";

export class StatusService {
  public constructor(
    private readonly factory?: Pick<DAOFactory, "createUserDAO" | "createStoryDAO" | "createFeedDAO" | "createFollowDAO">,
    private readonly authorization?: Pick<AuthorizationService, "authorize">
  ) {}

  public async postStatus(token: string, status: Status): Promise<void> {
    if (!this.factory || !this.authorization) throw new Error("Status dependencies are required.");
    const actorAlias = await this.authorization.authorize(token);
    if (status.post.trim().length === 0) throw new Error("[Bad Request] A nonempty post is required.");
    const author = await this.factory.createUserDAO().getUser(actorAlias);
    if (author === null) throw new Error("[Unauthorized] Invalid or expired authentication token.");

    // Only the text comes from the client; identity, profile, time, and ID are
    // authoritative server data. Preserve this one snapshot throughout delivery.
    const statusId = randomUUID();
    const timestamp = Date.now();
    const record: StoredStatus = {
      statusId, timestamp,
      status: { post: status.post, user: User.fromDto(author.profile).dto, timestamp, statusId },
    };
    await this.factory.createStoryDAO().putStatus(record);

    // The story's INSERT stream is the durable delivery handoff. Returning does
    // not depend on follower count; a queue outage cannot lose the saved event.
  }

  public loadMoreFeedItems(
    token: string,
    userAlias: string,
    pageSize: number,
    lastItem: Status | null
  ): Promise<[Status[], boolean]> {
    return this.loadStatuses(token, userAlias, pageSize, lastItem, "feed");
  }

  public loadMoreStoryItems(
    token: string,
    userAlias: string,
    pageSize: number,
    lastItem: Status | null
  ): Promise<[Status[], boolean]> {
    return this.loadStatuses(token, userAlias, pageSize, lastItem, "story");
  }

  private async loadStatuses(token: string, userAlias: string, pageSize: number,
    lastItem: Status | null, source: "story" | "feed"): Promise<[Status[], boolean]> {
    if (!this.factory || !this.authorization) throw new Error("Status dependencies are required.");
    await this.authorization.authorize(token);
    // Both lists need timestamp/ID identity. Only stories require the cursor's
    // author to match the owner: a feed contains snapshots from many authors.
    if (lastItem !== null) {
      const invalidIdentity = !isStatusId(lastItem.statusId) ||
        !Number.isSafeInteger(lastItem.timestamp) || lastItem.timestamp < 0;
      if (source === "story" && (invalidIdentity || lastItem.user.alias !== userAlias)) {
        throw new Error("[Bad Request] A story cursor must identify a persisted status by the requested author.");
      }
      if (invalidIdentity) throw new Error("[Bad Request] A feed cursor must identify a persisted status.");
    }
    if (await this.factory.createUserDAO().getUser(userAlias) === null) throw new Error("[Bad Request] User not found.");
    const cursor = lastItem === null ? null : { timestamp: lastItem.timestamp, statusId: lastItem.statusId! };
    const page = source === "story"
      ? await this.factory.createStoryDAO().getStory(userAlias, pageSize, cursor)
      : await this.factory.createFeedDAO().getFeed(userAlias, pageSize, cursor);
    return [page.items.map((record) => Status.fromDto(record.status)), page.nextCursor !== null];
  }
}
