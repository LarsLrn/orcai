# Review standards

Judgement calls for reviewers. Formatting, lint and types belong to `bun run verify`.

## Seams

- The same pipe, wrapper or guard at many call sites means the seam sits in the wrong place. Name the module that should own it.
- A hand-maintained list (tags, codes, keys, routes) that could be derived from types, contracts or config is a finding.
- An installed library feature or an existing helper that would delete code wins over new custom code. Check the installed version's docs in `node_modules`.

## Consistency

- Behaviour matches sibling components and the doc comments of the shared code beside it.
- Search lists replace their rows with a loading state as soon as the search changes, so users never see the previous search's rows as a result (see `usePickerList` and its `loading` flag).
- A change to what users see, beyond the bug being fixed, is a product decision: flag it rather than accept it.

## Tests

- Tests assert behaviour through the public interface. Representative cases per seam, not one pin per handler.
- A flaky test is fixed at its root cause in the test or the app. The fix never relaxes the assertion or changes the UI to suit the test.

## Comments

- Comments are short and rare and describe the code as it is, without history or decision record references.
