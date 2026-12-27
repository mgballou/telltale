// Testing Library gives the page 1 s to show what a `findBy` or `waitFor` asks for. These tests
// run the whole app over a real reader, and on a busy machine a page that was coming took
// longer. The limit catches one that never comes, so it sits under the test's own limit.
if (typeof document !== 'undefined') {
  const { configure } = await import('@testing-library/dom')
  configure({ asyncUtilTimeout: 10_000 })
}

export {}
