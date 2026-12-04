export function answerContext(answers: readonly string[]): string {
  return answers.length === 0
    ? ""
    : `${answers.map((answer) => `The user answered: ${answer}`).join(". ")}.`;
}
