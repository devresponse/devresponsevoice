# Questions: W2-CHAT (text chat)

Questions the design doesn't answer, with the reading taken (AGENTS.md rule 9).

## Q1. What counts as a reply when the visitor leaves

21.1: a reply is counted before the model is called "and given back when the model fails before its first word".

Reading: only a failure of the model, or an answer without a word (refused), gives it back. A visitor who leaves doesn't: otherwise asking and leaving, over and over, would use the model past every limit.

## Q2. Does an organization with its own OpenAI key use the allowance?

21.1: it "runs on that key (7.5)". It says nothing of the allowance.

Reading: yes, the same number, since the allowance also bounds abuse of the organization's own key. An operator can raise it for that organization. **For Yuri.**

## Q3. How large is the platform's daily limit at first?

21.1 gives no number. Reading: 2,000 AI replies a UTC day, about US$16 at OpenAI Sol's price in 21.1. It is a stored setting (`PATCH /v1/ops/chat/settings`). **For Yuri**, before many organizations use the chat.

## Q4. When is a passage good enough to answer with, without a model?

Reading: when it has at least half of the question's meaningful words (without the little words of English and French, and with their other endings counted). Below that the chat says it found nothing, because a passage about something else reads as a wrong answer.

## Q5. How long does a session last?

21.3 says that the token's expiry is stored, not how long it is. Reading: 30 days from the conversation's start (contracts `CHAT_LIMITS.SESSION_DAYS`), so a visitor who comes back finds the chat, within the 90 days it is kept.

## Q6. What are the limits per visitor and address?

21.6 gives none. Reading, in `src/limits.ts`: 30 chats started an hour, 120 messages, 600 loads of the widget and 3,000 looks for new messages in 10 minutes per address (an open chat that waits for the team looks every 5 seconds, and an office shares an address); 10 messages a minute and 200 in all per conversation. They are counted in each copy's memory, as api-kit's are (its Q1). An address is a key in memory only, never stored or logged.

## Q7. Which sources does an AI answer name?

Reading: the passages given to the model whose words the answer has. The model isn't asked, because it can name one it didn't use. An answer in another language than its passage names none.

## Q8. What happens to a deleted widget's conversations?

Reading: the widget stops at once, sessions included, and its conversations stay for the organization to read until their 90 days end. The nightly job then deletes the widget's row.

## Q9. How many requests may a visitor send the team?

Each one emails staff. Reading: 5 in a conversation (contracts `CHAT_LIMITS.REQUESTS_PER_CONVERSATION`) and 10 an hour per address. How the team takes part in a chat is the contracts' Q276.

## Q10. May a visitor say whether an answer helped?

The design doesn't say. Reading: yes, helpful or not, for each answer, and it can be changed or taken back. Staff list the conversations with an unhelpful answer (`GET /v1/chat/conversations?unhelpful=true`), next to those with an unanswered question, to see what the knowledge base lacks.

## Q11. Where does a messaging app's adapter live?

20.5 lists the adapter packages, and none is for a messaging app. Reading: in this package, `src/channels/`, behind the contracts' `ChatChannelAdapter`, until a design change lists one. It uses `fetch` and no SDK. Moving it is one import in `src/runtime.ts`.

## Q12. What are the limits in a messaging app?

Reading: the website's, where they fit. 10 messages a minute per person, and the rest are dropped without an answer, because an answer to each would double a flood. 200 messages a conversation, and then a new one starts by itself. 5 emails to staff a conversation; after that the request is only in the list of those who wait. An AI answer counts in the same monthly allowance. There is no limit per address, since every request comes from the app's servers.

## Q13. What if somebody writes several messages before an answer?

Reading: they are answered together, once. People split a question over several short messages in these apps.

## Q14. What does somebody get who sends a picture or a voice note?

Reading: a line saying that the chat reads only text. Nothing is downloaded: only the `parser` role opens files (7.7).

## Q15. May one account be connected twice?

An app sends an account's messages to one address, so a second connection would silently take over the first. Reading: once in all of Voice; the second gets a 409. That shows only that the account is in use, to somebody who already holds its key.

## Q16. Which browsers does the website widget support?

The design names none. Reading: those with constructed style sheets and `color-mix`, so Safari and iOS 16.4, Chrome and Edge 111, Firefox 113, and later. In an older one the site shows no chat button and its console says why; nothing else on the site changes.

## Q17. What becomes of the 300 free AI replies a month?

The billing design (`docs/design/billing-design.md`) has one balance of AI credits for everything, and one credit pays for a chat reply. Reading: the credits replace the default monthly number, so a paid tier isn't stopped at 300; the platform's daily limit stays, because it protects the operator's bill; and a number the operator set for one organization stays as a limit on top of its credits. A reply on the organization's own model key costs no credit. One that broke off after its first word is kept as the visitor saw it, and costs nothing.
