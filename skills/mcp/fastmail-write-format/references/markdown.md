# Markdown support

`markdownBody` is GitHub-flavored Markdown. The server converts it to plain HTML tags without styles, so the mail program of the reader decides on fonts, table borders and colors.

## Works

| Markdown | HTML result |
|---|---|
| `**bold**` | `<strong>bold</strong>` |
| `*italic*` | `<em>italic</em>` |
| `~~old~~` | `<del>old</del>` |
| `# Title` | `<h1>Title</h1>` |
| `### Part` | `<h3>Part</h3>` |
| `- item` | `<li>item</li>` |
| `1. first` | `<ol>` |
| `[text](https://example.com)` | `<a href="https://example.com">text</a>` |
| `https://example.com` | `<a href="https://example.com">https://example.com</a>` |
| `sam@example.com` | `<a href="mailto:sam@example.com">sam@example.com</a>` |
| `> quote` | `<blockquote>` |
| `` `code` `` | `<code>code</code>` |
| `---` | `<hr>` |
| `![Logo](https://example.com/logo.png)` | `<img src="https://example.com/logo.png" alt="Logo">` |

- A code block between lines of three backticks becomes `<pre><code>`. There are no syntax colors.
- One line break becomes `<br>`. An empty line starts a new paragraph.
- Nested lists work. Indent the inner list by two spaces.
- Put a backslash before a sign to show it as it is: `\*not italic\*`.

## Table

```markdown
| Item | Price |
|---|--:|
| Chairs | 120 |
| Lamp | 45 |
```

This becomes a real `<table>`. `--:` aligns a column to the right. Tables have no borders in most mail programs. Put an empty line before and after the table.

## Does not work

| Markdown | What the reader sees |
|---|---|
| `==mark==` | `==mark==` |
| `:smile:` | `:smile:` (type the emoji itself: 🙂) |
| `x^2^` | `x^2^` |
| `$a+b$` | `$a+b$` |
| `> [!NOTE]` | A quote that starts with `[!NOTE]` |
| `#Title` | `#Title` (a heading needs a space after `#`) |

- Do not use footnotes or `H~2~O`. They turn into a wrong link and struck-out text.
- Task lists (`- [ ] task`) become `<input>` checkboxes, which many mail programs hide. Use a normal list.
- A picture in Markdown is a link to the web, and many mail programs block it at first. A picture from a file cannot be put into the text. Attach it.
- HTML tags inside the Markdown go into the email unchanged. Do not copy HTML from an email or a web page into it.
