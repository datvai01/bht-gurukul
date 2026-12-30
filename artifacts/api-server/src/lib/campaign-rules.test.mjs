import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCampaignEmail, checkAnswers, isDate, launchProblem, readDraft } from "./campaign-rules.ts";

const draft = (part = {}) => ({
  name: "Summer Camp 2027 – Interest Survey", description: "", startDate: "2027-03-01", endDate: "2027-03-31",
  emailSubject: "Summer camp", emailHtml: "<p>Please tell us</p>", audience: "all", memberIds: [],
  questions: [{ text: "Are you interested?", type: "yes_no_maybe", required: true }], ...part,
});
const question = part => ({ id: 1, text: "Q", type: "text", options: [], required: false, ...part });

test("a draft may be incomplete, but what it holds must be valid", () => {
  assert.equal(readDraft(draft({ startDate: "", endDate: "", emailSubject: "", emailHtml: "", questions: [] })).ok, true);
  const refused = [
    [{ name: "  " }, /name/], [{ startDate: "2027-02-30" }, /start date/], [{ endDate: "2027-02-01" }, /on or after/],
    [{ audience: "everyone" }, /who receives/], [{ audience: "selected", memberIds: ["1"] }, /selected members/],
    [{ questions: [{ text: "", type: "text" }] }, /Question 1: enter/], [{ questions: [{ text: "Q", type: "stars" }] }, /answer type/],
    [{ questions: [{ text: "Q", type: "single", options: ["June", " "] }] }, /two choices/],
    [{ questions: [{ text: "Q", type: "multiple", options: ["June", "june"] }] }, /the same/],
  ];
  for (const [part, message] of refused) {
    const result = readDraft(draft(part));
    assert.equal(result.ok, false, JSON.stringify(part));
    assert.match(result.error, message);
  }
  for (const body of [undefined, null, [], "text", { questions: [null] }]) assert.equal(readDraft(body).ok, false);
});

test("unsafe email content is removed when a draft is saved", () => {
  const { draft: saved } = readDraft(draft({ emailHtml: '<p onclick="x()">Hi<script>alert(1)</script></p>', emailSubject: "A\r\nBcc: x@example.com" }));
  assert.equal(saved.emailHtml, "<p>Hi</p>");
  assert.doesNotMatch(saved.emailSubject, /[\r\n]/);
});

test("launching asks for whatever is missing", () => {
  assert.equal(launchProblem(draft(), 1, "2027-02-01"), null);
  assert.equal(launchProblem(draft(), 1, "2027-03-31"), null); // the end date is still open
  assert.match(launchProblem(draft(), 1, "2027-04-01"), /already passed/);
  assert.match(launchProblem(draft({ startDate: null }), 1, "2027-02-01"), /start date/);
  assert.match(launchProblem(draft({ emailSubject: "" }), 1, "2027-02-01"), /subject/);
  assert.match(launchProblem(draft({ emailHtml: "<p> </p>" }), 1, "2027-02-01"), /message/);
  assert.match(launchProblem(draft(), 0, "2027-02-01"), /question/);
  assert.match(launchProblem(draft({ audience: "selected" }), 1, "2027-02-01"), /member/);
});

test("answers are checked for every question type", () => {
  const one = (part, answer) => {
    const result = checkAnswers([question(part)], { 1: answer });
    return result.ok ? result.answers[1] : result.fields[1];
  };
  assert.equal(one({ type: "yes_no_maybe" }, "Maybe"), "Maybe");
  assert.match(one({ type: "yes_no_maybe" }, "Perhaps"), /one of the answers/);
  assert.equal(one({ type: "single", options: ["June", "July"] }, "July"), "July");
  assert.match(one({ type: "single", options: ["June", "July"] }, ["July"]), /one of the answers/);
  assert.deepEqual(one({ type: "multiple", options: ["Yoga", "Music", "Art"] }, ["Art", "Yoga"]), ["Yoga", "Art"]);
  assert.match(one({ type: "multiple", options: ["Yoga", "Music"] }, ["Yoga", "Chess"]), /from the list/);
  assert.equal(one({ type: "number" }, " 2 "), 2);
  assert.equal(one({ type: "number" }, "0"), 0);
  for (const bad of ["two", "-1", "1e3", Infinity]) assert.match(one({ type: "number" }, bad), /number/);
  assert.equal(one({ type: "date" }, "2027-06-14"), "2027-06-14");
  assert.match(one({ type: "date" }, "06/14/2027"), /valid date/);
  assert.equal(one({}, "  Thank you "), "Thank you");
  assert.match(one({}, "x".repeat(2001)), /2,000/);
  assert.match(one({}, { a: 1 }), /text/);
});

test("only mandatory questions must be answered, and unknown answers are ignored", () => {
  const questions = [question({ required: true }), question({ id: 2 })];
  assert.deepEqual(checkAnswers(questions, { 2: "x" }).fields, { 1: "Please answer this question." });
  assert.deepEqual(checkAnswers(questions, { 1: "yes", 99: "x" }).answers, { 1: "yes" });
  for (const input of [null, undefined, "text", []]) assert.equal(checkAnswers(questions, input).ok, false);
  assert.equal(isDate("2027-13-01"), false);
});

test("each email greets the member and holds their own link; a reminder says so", () => {
  const campaign = { emailSubject: "Summer camp", emailHtml: "<p>Please tell us</p>", endDate: "2027-03-31" };
  const email = buildCampaignEmail(campaign, "Anita <b>", "https://example.com/survey?id=abc");
  assert.equal(email.subject, "Summer camp");
  assert.match(email.html, /Namaste Anita &lt;b&gt;,/);
  assert.match(email.html, /href="https:\/\/example\.com\/survey\?id=abc"/);
  assert.match(email.text, /https:\/\/example\.com\/survey\?id=abc/);
  assert.match(email.text, /March 31, 2027/);
  assert.equal(buildCampaignEmail(campaign, "Anita", "#", true).subject, "Reminder: Summer camp");
});
