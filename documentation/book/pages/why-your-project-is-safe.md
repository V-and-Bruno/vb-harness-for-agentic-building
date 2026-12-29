Models are often wrong, and say they are done when they are not. So the model only proposes, and plain code decides.

:::big
A model that says "done" never makes a piece done. Your own checks do.
:::

## What happens in a build

:::steps
1. **Copy.** The work happens on a separate branch, in a folder of its own. Your checks run once, to know what already failed before.
2. **Plan.** Your request becomes small pieces, each with a way to prove it. Code looks for gaps in the plan.
3. **Write.** The model sees only what a piece needs. It answers with exact edits. One that does not fit the file is refused.
4. **Check.** Your type check, lint, build and tests decide. What fails goes back to the model with the reason.
5. **Review.** A problem that is found counts only when a test proves it.
:::

## What stays private

- With a model on your own computer, your code and chats stay there.
- Files that look like secrets are kept away from models. That is a rule by name and content, so still take care with what you share.
- An online model gets what you send it. That is between you and its company.
- The app answers only your own computer, until you [share it with your phone](use-it-from-your-phone).

:::note
Checks find what they are made to find. A project with good tests is held to more than one without any.
:::
