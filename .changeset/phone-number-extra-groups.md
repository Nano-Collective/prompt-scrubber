---
"@nanocollective/prompt-scrub": patch
---

Fixed the end of an international phone number being left in the clear when the number is written in more than four groups. `+33 6 12 34 56 78` was sent as `«Phone_1» 56 78` and `+44 (0) 20 7946 0958` as `«Phone_1» 0958`. The number now takes up to four more groups of two to four digits, as long as it stays within the 15 digits E.164 allows (a `(0)` trunk prefix is not counted). A single digit after the number, or a group that would take it past 15 digits, is left alone. A short group right after a shorter number, such as a year, can now be taken in with it, which redacts more, never less.
