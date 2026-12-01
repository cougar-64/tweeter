// AI-assisted: see AI-ATTRIBUTION.md
import { randomUUID } from "node:crypto";
import { anything, instance, mock, spy, verify, when } from "@typestrong/ts-mockito";
import { LoginRequest, PagedStatusItemRequest } from "tweeter-shared";
import { PostPresenter, type PostView } from "../../src/model.presenter/PostPresenter";
import { StatusService } from "../../src/model.service/StatusService";
import { loadLiveTestContext, registerLiveUser, type LiveTestContext } from "./support/liveTestContext";

describe("Posting through the presenter to the persisted story", () => {
  let context: LiveTestContext;
  beforeAll(async () => { context = await loadLiveTestContext(); });
  afterAll(async () => { await context?.cleanup(); });

  it("logs in, posts through the real service, displays success, and appends all status details", async () => {
    // An isolated account preserves the read-only passoff fixture snapshots.
    const [registered, registrationToken] = await registerLiveUser(context, "Presenter");
    await context.logout(registrationToken);
    const [user, token] = context.track(await context.facade.login(new LoginRequest(registered.alias, context.password)));
    const request = () => new PagedStatusItemRequest(token.token, user.alias, 10, null);
    const [before] = await context.facade.getMoreStory(request());
    expect(before).toEqual([]);

    const view = mock<PostView>();
    when(view.displayInfoMessage(anything(), 0)).thenReturn("posting-toast");
    const presenterSpy = spy(new PostPresenter(instance(view)));
    // Only the view is mocked. The spy injects a real service and real facade.
    when(presenterSpy.service).thenReturn(new StatusService(context.facade));
    const text = `Presenter integration ${randomUUID()}\n@user1 https://example.com`;
    const started = Date.now();
    await instance(presenterSpy).submitPost(text, user, token);
    const finished = Date.now();

    verify(view.displayInfoMessage("Successfully Posted!", 2000)).once();
    verify(view.displayErrorMessage(anything())).never();
    verify(view.setPost("")).once();
    verify(view.deleteMessage("posting-toast")).once();
    verify(view.setIsLoading(false)).once();

    const [story, hasMore] = await context.facade.getMoreStory(request());
    expect(hasMore).toBe(false);
    expect(story).toHaveLength(before.length + 1);
    const posted = story[0];
    expect(posted.post).toBe(text);
    expect(posted.user.dto).toEqual(user.dto);
    expect(posted.timestamp).toBeGreaterThanOrEqual(started);
    expect(posted.timestamp).toBeLessThanOrEqual(finished);
    expect(posted.statusId).toMatch(/^[a-f0-9-]{36}$/);
    expect(posted.dto).toEqual({ post: text, user: user.dto, timestamp: posted.timestamp, statusId: posted.statusId });
  });
});
