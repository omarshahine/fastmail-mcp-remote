- **{{update_draft}} replaces the whole message, and the draft ID changes.** Use the new ID from the answer for each later step.
<!-- if: get_email -->
- **Read the draft first,** and pass the complete new message with only your change in it.
- **Compare the old text in the answer** with the draft that you read. If something is gone that the user did not ask to remove, for example a forwarded text, call {{update_draft}} again at once with the new ID, and put it back.
<!-- else -->
- **This connection cannot read a draft,** and the answer does not show the old text. Change the text only of a draft that you wrote yourself in this conversation.
<!-- end -->
- **Leave out the quoted original and the forwarded message.** The one in the draft stays as it is, also when the user made it shorter. The answer says `Quoted original preserved` or `Forwarded message preserved`.
- **If the answer says `was not changed`,** the old draft is still there. It is not certain where the message ends and the quote begins, for example after a change in Fastmail, in a reply without a quote, with a second quote in the message, or in a new draft with a line that ends in `:` or with lines such as `Phone:`. The user makes the change in Fastmail. If Fastmail gives the text of the draft only in part, that is the only way.
- **{{no_quote}} replaces the complete old text, with the quoted or forwarded message.** Use it only when the user wants that quote removed[[get_email: , or after the answer `was not changed`, when you read the complete draft and it has no quote. Do not use it in the first try]].
- **Pass the text in {{markdown}} too,** or the draft loses its formatting. If the answer has a `Warning`, tell the user.
- **The user makes these changes in Fastmail:** recipients, subject, sender, removing a file, and a draft with colors, fonts or pictures in the text[[get_email:  ({{raw_view}} shows them)]]. Do not make a new draft in its place.
