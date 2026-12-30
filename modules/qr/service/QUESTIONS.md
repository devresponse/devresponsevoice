# Questions: W2-QR (QR codes)

The readings taken where Yuri's request of 30 December 2026 left room (AGENTS.md rule 9).

## Q1. Does the code hold the website's own address, as in the current product?

Reading: no. It holds a short address that redirects. The request says "allow redirection", a printed code can then be changed, and scans can be counted. The price: the code works only while Voice answers.

## Q2. Which tiers have it?

Reading: all of them, at no credits. A scan costs one small query.

## Q3. Who may make codes?

Reading: whoever has `voice.agents.manage`, the key that sets up the chat windows. A key of its own would need a change in AUTH.

## Q4. How does Voice know the public business page?

AlloPages knows a business by an internal number when it opens the account in Voice, not by its page's address. Reading: a person enters the address once. AlloPages could send it with the enrolment later (design 22.6).

## Q5. What is kept about a scan?

Reading: a count per day and the time of the last one. No address, device, place or cookie, so no consent is needed.

## Q6. How long are deleted codes, daily counts and old addresses kept?

Reading: as long as the organization. A deleted code's row keeps its slug from being given again, and its old addresses say where paper led if somebody misused it. The design names no period; setting one is Yuri's.
