# Facet 0.1.2

- **Servers that need a key**: model servers and the tool (MCP) server can each have a key in Settings: a plain key is sent as `Authorization: Bearer …`, or write a whole header such as `X-Api-Key: …`. Keys go to the board when you send personas; phones you share with use the servers through the desktop app without ever seeing them; exported persona packs never include them.
- **Other speech models**: Settings → Voice can pick any speech model your servers offer. Models that don't clone a voice use the persona's new *Voice name* (or `alloy`).
- **Stricter servers**: if a server rejects the extra settings Facet sends with a chat request, Facet retries without them and remembers that for the server.
- **Clock**: a new cartoon face, a round orange wall clock with lashes.

**On the board** (flash it again from the app's flasher; leave *erase* unticked to keep its Wi-Fi):

- **Several Wi-Fi networks**: it remembers up to 8 and joins the strongest it can see, and moves to a better one when its signal gets weak. Add or forget networks in the Persona Studio's *Send to device* dialog, or load them from a file.
- **HTTPS servers**: it can reach model and tool servers over `https://`, checking their certificates, so servers on the internet work too.
- **DNS fallback**: if your network's DNS server doesn't answer, it asks 1.1.1.1.
- **Check servers**: a button in *Send to device* has the board test every server it's set up for and say what's wrong (wrong key, untrusted certificate, unknown name, no answer).
