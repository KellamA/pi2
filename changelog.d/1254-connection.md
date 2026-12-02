### Fixed
- On iPhone, if pi²'s relay dropped the connection kept open for a session just ended at the moment pi² was opened again, the new session could be left with no relay until pi² was locked and opened once more. It now opens a new connection to the relay.
- An iPhone paired while the Mac's **Reach through pi²'s relay** was off no longer says "relay unreachable" in Settings › This iPhone, and its Unpair confirmation no longer says the relay will tell the Mac. Its Live Activities no longer ask iOS for push tokens that no relay could use, and the first screen no longer says a relay was tried after an unpairing the Mac was not told of.
- When iOS reports that the iPhone could not register for notifications, pi² now has the relay forget the token it held, rather than keep pushing to it.
