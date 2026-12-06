// AI-assisted: see AI-ATTRIBUTION.md
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { S3Client } from "@aws-sdk/client-s3";
import { loadAWSConfig, type AWSConfig } from "../../../config/AWSConfig";
import type { DAOFactory } from "../DAOFactory";
import type { FollowDAO } from "../FollowDAO";
import type { StoryDAO } from "../StoryDAO";
import type { FeedDAO } from "../FeedDAO";
import { DynamoDBFollowDAO } from "../dynamodb/DynamoDBFollowDAO";
import { DynamoDBStoryDAO } from "../dynamodb/DynamoDBStoryDAO";
import { DynamoDBFeedDAO } from "../dynamodb/DynamoDBFeedDAO";
import type { ImageDAO } from "../ImageDAO";
import type { SessionDAO } from "../SessionDAO";
import type { UserDAO } from "../UserDAO";
import { DynamoDBSessionDAO } from "../dynamodb/DynamoDBSessionDAO";
import { DynamoDBUserDAO } from "../dynamodb/DynamoDBUserDAO";

export interface AWSDAOClients {
  readonly documentClient: DynamoDBDocumentClient;
  readonly s3Client: S3Client;
}

/** Complete AWS implementation; each DAO reuses the instance's SDK clients. */
export class AWSDAOFactory implements DAOFactory {
  private readonly userDAO: UserDAO;
  private readonly sessionDAO: SessionDAO;
  private imageDAO: ImageDAO | undefined;
  private readonly followDAO: FollowDAO;
  private readonly storyDAO: StoryDAO;
  private readonly feedDAO: FeedDAO;

  public constructor(
    private readonly config: AWSConfig = loadAWSConfig(),
    private readonly clients?: AWSDAOClients
  ) {
    const documentClient = clients?.documentClient ?? DynamoDBDocumentClient.from(new DynamoDBClient({ region: config.region }));
    this.userDAO = new DynamoDBUserDAO(documentClient, config.usersTableName);
    this.sessionDAO = new DynamoDBSessionDAO(documentClient, config.sessionsTableName);
    this.followDAO = new DynamoDBFollowDAO(documentClient, config.followsTableName, config.usersTableName);
    this.storyDAO = new DynamoDBStoryDAO(documentClient, config.storiesTableName);
    this.feedDAO = new DynamoDBFeedDAO(documentClient, config.feedsTableName);
  }

  public createUserDAO(): UserDAO {
    return this.userDAO;
  }

  public createSessionDAO(): SessionDAO {
    return this.sessionDAO;
  }

  public createImageDAO(): ImageDAO {
    if (this.imageDAO === undefined) {
      // Keep S3 module evaluation/client setup out of cold feed/post requests.
      // Literal requires remain bundled by SAM/esbuild and load on first use.
      const { S3Client } = require("@aws-sdk/client-s3") as typeof import("@aws-sdk/client-s3");
      const { S3ImageDAO } = require("../s3/S3ImageDAO") as typeof import("../s3/S3ImageDAO");
      this.imageDAO = new S3ImageDAO(this.clients?.s3Client ?? new S3Client({ region: this.config.region }),
        this.config.profileImagesBucket, this.config.region);
    }
    return this.imageDAO;
  }

  public createFollowDAO(): FollowDAO {
    return this.followDAO;
  }

  public createStoryDAO(): StoryDAO {
    return this.storyDAO;
  }

  public createFeedDAO(): FeedDAO {
    return this.feedDAO;
  }
}
