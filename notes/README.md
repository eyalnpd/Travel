# Owner notes

`note.json` is read by the relay every minute. A note with a higher `id` than the last one seen, a `title`, and an `at`
time (milliseconds) within the last 45 minutes is sent to the owner's phone as a Travel Status notification. Nothing else
happens with it. This folder is public: plane status only, never names or personal details.
