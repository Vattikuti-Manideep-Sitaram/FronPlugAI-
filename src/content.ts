// Example: underline every <a> tag
for (const a of Array.from(document.querySelectorAll("a"))) {
  (a as HTMLElement).style.textDecoration = "underline";
}
