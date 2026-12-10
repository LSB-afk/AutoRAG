import { describe, expect, it } from "vitest";
import { GitHubConnector } from "../../../src/datasource/skills/github/connector.ts";
import { GitHubSkill } from "../../../src/datasource/skills/github/skill.ts";
import { createMockFetch } from "../../fixtures/mock-fetch.ts";

const ISSUES = [
	{
		number: 12,
		title: "Crash on startup",
		body: "The app crashes when the config file is missing.",
		state: "open",
		updated_at: "2024-03-01T00:00:00.000Z",
		labels: [{ name: "bug" }],
	},
	{
		number: 13,
		title: "Add dark mode",
		body: "",
		state: "open",
		updated_at: "2024-03-02T00:00:00.000Z",
		labels: [],
		pull_request: { url: "pr" },
	},
];

const DISCUSSED_ISSUES = [{ ...ISSUES[0], comments: 2 }, ISSUES[1]];

const COMMENTS = [
	{
		issue_url: "https://api.github.com/repos/acme/app/issues/12",
		user: { login: "maintainer" },
		body: "Fixed by creating the default configfile on first launch.",
	},
	{
		issue_url: "https://api.github.com/repos/acme/app/issues/12",
		user: { login: "reporter" },
		body: "Stack trace points at loadSettingsOrThrow.",
	},
	{
		issue_url: "https://api.github.com/repos/acme/app/issues/99",
		user: { login: "stranger" },
		body: "Belongs to an issue that was not fetched.",
	},
];

describe("GitHubConnector", () => {
	it("returns not-configured without repos", async () => {
		expect(await new GitHubConnector({}).fetch()).toMatchObject({ ok: false, reason: "not-configured" });
	});

	it("works unauthenticated for public repos", async () => {
		const mock = createMockFetch([{ match: "/repos/acme/app/issues", json: ISSUES }]);
		const result = await new GitHubConnector({
			repos: ["acme/app"],
			tokenEnv: "GITHUB_TEST_UNSET",
			fetchImpl: mock.fetchImpl,
		}).fetch();
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.documents).toHaveLength(2);
			const issue = result.documents.find((d) => d.docId === "acme-app-12");
			expect(issue).toMatchObject({
				hierarchy: ["acme", "app", "issues"],
				title: "#12 Crash on startup",
				metadata: { kind: "issue", labels: ["bug"] },
			});
			const pull = result.documents.find((d) => d.docId === "acme-app-13");
			expect(pull).toMatchObject({ hierarchy: ["acme", "app", "pulls"], metadata: { kind: "pull" } });
		}
	});

	it("degrades a missing repo to a warning and keeps other repos", async () => {
		const mock = createMockFetch([
			{ match: "/repos/acme/missing/issues", status: 404 },
			{ match: "/repos/acme/app/issues", json: ISSUES },
		]);
		const result = await new GitHubConnector({
			repos: ["acme/missing", "acme/app"],
			fetchImpl: mock.fetchImpl,
		}).fetch();
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.documents).toHaveLength(2);
			expect(result.warnings?.some((w) => w.includes("acme-missing"))).toBe(true);
		}
	});

	it("maps 401 to auth and 403 to rate-limited", async () => {
		const authMock = createMockFetch([{ match: "/issues", status: 401 }]);
		expect(await new GitHubConnector({ repos: ["a/b"], fetchImpl: authMock.fetchImpl }).fetch()).toMatchObject({
			ok: false,
			reason: "auth",
		});
		const rateMock = createMockFetch([{ match: "/issues", status: 403 }]);
		expect(await new GitHubConnector({ repos: ["a/b"], fetchImpl: rateMock.fetchImpl }).fetch()).toMatchObject({
			ok: false,
			reason: "rate-limited",
		});
	});

	it("appends comments to their issue in chronological order", async () => {
		const mock = createMockFetch([
			{ match: "/repos/acme/app/issues/comments", json: COMMENTS },
			{ match: "/repos/acme/app/issues", json: DISCUSSED_ISSUES },
		]);
		const result = await new GitHubConnector({ repos: ["acme/app"], fetchImpl: mock.fetchImpl }).fetch();
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.documents).toHaveLength(2);
			expect(result.documents.find((d) => d.docId === "acme-app-12")?.content).toBe(
				[
					"Crash on startup",
					"The app crashes when the config file is missing.",
					"reporter: Stack trace points at loadSettingsOrThrow.",
					"maintainer: Fixed by creating the default configfile on first launch.",
				].join("\n\n"),
			);
			expect(result.documents.find((d) => d.docId === "acme-app-13")?.content).toBe("Add dark mode");
		}
	});

	it("skips the comments request when no issue has comments", async () => {
		const mock = createMockFetch([{ match: "/repos/acme/app/issues", json: ISSUES }]);
		await new GitHubConnector({ repos: ["acme/app"], fetchImpl: mock.fetchImpl }).fetch();
		expect(mock.requests.filter((request) => request.includes("/issues/comments"))).toHaveLength(0);
	});

	it("keeps issues and warns when the comments request fails", async () => {
		const mock = createMockFetch([
			{ match: "/repos/acme/app/issues/comments", status: 500 },
			{ match: "/repos/acme/app/issues", json: DISCUSSED_ISSUES },
		]);
		const result = await new GitHubConnector({ repos: ["acme/app"], fetchImpl: mock.fetchImpl }).fetch();
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.documents).toHaveLength(2);
			expect(result.documents.find((d) => d.docId === "acme-app-12")?.content).toBe(
				"Crash on startup\n\nThe app crashes when the config file is missing.",
			);
			expect(result.warnings).toHaveLength(1);
		}
	});

	it("warns on malformed repo entries without failing", async () => {
		const mock = createMockFetch([{ match: "/repos/acme/app/issues", json: [] }]);
		const result = await new GitHubConnector({
			repos: ["not-a-repo", "acme/app"],
			fetchImpl: mock.fetchImpl,
		}).fetch();
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.warnings?.length).toBeGreaterThan(0);
	});
});

describe("GitHubSkill", () => {
	it("indexes and searches with opaque /github sources", async () => {
		const mock = createMockFetch([{ match: "/repos/acme/app/issues", json: ISSUES }]);
		const skill = new GitHubSkill({
			instanceId: "acme",
			connectorOptions: { repos: ["acme/app"], token: "ghp_secret", fetchImpl: mock.fetchImpl },
		});
		expect(skill.describe()).toMatchObject({ name: "github", datasourceId: "github" });
		expect(await skill.index()).toMatchObject({ ok: true, chunkCount: 2 });
		const [method] = skill.retrievalMethods();
		const hits = await method?.retrieve("crash startup config", { topK: 5 });
		expect(hits?.[0]?.source).toMatch(/^\/github\/acme\/chunks\//);
		expect(JSON.stringify(hits)).not.toContain("ghp_secret");
	});

	it("finds an issue by a term that appears only in a comment", async () => {
		const mock = createMockFetch([
			{ match: "/repos/acme/app/issues/comments", json: COMMENTS },
			{ match: "/repos/acme/app/issues", json: DISCUSSED_ISSUES },
		]);
		const skill = new GitHubSkill({
			instanceId: "acme",
			connectorOptions: { repos: ["acme/app"], fetchImpl: mock.fetchImpl },
		});
		await skill.index();
		const [method] = skill.retrievalMethods();
		const hits = await method?.retrieve("loadSettingsOrThrow", { topK: 5 });
		expect(hits?.[0]?.source).toBe("/github/acme/chunks/acme-app-12");
	});
});
