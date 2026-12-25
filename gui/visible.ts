const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|\udb40[\udc00-\udfff]/g

/** Makes a guest's prompt safe to review: nothing invisible, reordered or running off the edge. */
export function visible(prompt: string) {
  return prompt
    .replace(/\r\n/g, "\n")
    .replace(HIDDEN, "\ufffd")
    .replace(/[^\S\n]/g, " ")
    .replace(/\S{40}(?=\S)/g, "$&\n")
}

/** Splits text into screens of short lines, so a long prompt can't be cut off. */
export function pages(text: string, width: number, height: number) {
  const lines = text.split("\n").flatMap((line) => {
    const wrapped: string[] = []
    let rest = line
    while (rest.length > width) {
      const space = rest.lastIndexOf(" ", width)
      const end = space > 0 ? space : width
      wrapped.push(rest.slice(0, end))
      rest = rest.slice(space > 0 ? end + 1 : end)
    }
    return [...wrapped, rest]
  })
  return Array.from({ length: Math.ceil(lines.length / height) }, (_, index) =>
    lines.slice(index * height, (index + 1) * height).join("\n"),
  )
}