# PrathUno

A simple color-matching card game in the browser. No ads, no sign-up, no timers. Nothing ever plays for you.

**Play:** https://prathamesh-git9.github.io/PrathUno/

- **Play on this laptop:** against the computer (Easy / Medium / Hard), or pass-and-play with friends next to you.
- **Play online:** create a room, share the 5-letter code or invite link, and friends join from their own laptops (2–6 players, computer players can fill seats).

- **House rules:** Stacking (+2 on +2, +4 on +4 … keep adding), Big draw cards (Wild +6 and Wild +10), starting hand of 5, 7 or 10.
- **Manual play:** nothing is done for you. You pick up penalty cards yourself, you choose to Pass, and no computer takes over a friend's seat.

Online play goes through public MQTT websocket relays (test.mosquitto.org, HiveMQ, EMQX). The host's browser runs the game and listens on all three relays, so the host should keep their tab open.
