import { describe, expect, it } from "vitest";
import { newTeam } from "../config";
import { applyProposal, describeChange } from "../teamRegistry";

describe("team registry", () => {
  const platform = { ...newTeam("Platform", ["mira", "dex"]), id: "platform" };

  it("creates, updates and deletes", () => {
    const web = { ...newTeam("Web", ["kai"]), id: "web" };
    let teams = applyProposal([platform], { kind: "create", teamId: "web", team: web });
    expect(teams.map((t) => t.id)).toEqual(["platform", "web"]);
    teams = applyProposal(teams, { kind: "update", teamId: "web", team: { ...web, members: ["kai", "rhea"] } });
    expect(teams[1].members).toEqual(["kai", "rhea"]);
    teams = applyProposal(teams, { kind: "delete", teamId: "platform", team: platform });
    expect(teams.map((t) => t.id)).toEqual(["web"]);
  });

  it("refuses duplicate creates and updates to missing teams", () => {
    expect(() => applyProposal([platform], { kind: "create", teamId: "platform", team: platform })).toThrow(/already exists/);
    expect(() => applyProposal([], { kind: "update", teamId: "platform", team: platform })).toThrow(/no longer exists/);
  });

  it("describes changes for reviewers", () => {
    const after = { ...platform, name: "Platform Eng", members: ["mira", "noor"] };
    expect(describeChange(platform, after, "update")).toEqual(["Rename Platform → Platform Eng", "Add noor", "Remove dex"]);
  });
});
