
# Models and providers

This page is for the person using pi². It says how to connect the models you already have, including a model server you run yourself, choose which of them show in the menus, add one pi² does not know yet, and choose the model new agents start on.

pi² is a client of model servers: it sends requests to providers and servers, and does not download, install or run models itself. To use a model on this Mac, run a model server on it (Ollama, LM Studio and llama.cpp are common ones) and connect it as an endpoint ([below](#a-server-you-run)). If you used a model that an earlier pi² downloaded and ran under **On this Mac**, [Moving from models on this Mac](local-models.md) says what has changed and how to choose a replacement.

## Connecting a model

Set up providers on the Mac, in **Settings › Providers**, in three sections:

- **Subscriptions**: sign in with a plan you already pay for (**Sign In…**), such as Claude Pro or Max, a ChatGPT subscription, GitHub Copilot or xAI. Each provider decides whether its subscription may be used from another app; check their terms.
- **Hosted and local endpoints**: **Add Endpoint…** for any server that speaks the OpenAI or Anthropic API: Ollama, LM Studio, vLLM, llama.cpp, or a gateway you run, on this Mac, elsewhere on your network or hosted ([A server you run](#a-server-you-run)). **Edit…** and **Remove** change it later.
- **API keys**: **Add Key…** for any of 40 or so providers, with a search field to find one.

Keys and sign-ins are kept in the macOS Keychain, never in pi²'s files. A new installation's welcome offers the common sign-ins, and an Ollama or LM Studio server it finds running on this Mac, so you can connect one before anything else.

Each agent can use a different model, and so can each chat.

## A server you run

An endpoint is a model server that you, or someone you pay, keeps running: pi² sends it requests while a conversation uses one of its models, and does nothing else with it. pi² does not install, start, stop or update the server, and does not download models for it. Start it, load its models and keep it running with its own app or commands, as its own documentation says.

### Adding one

In **Settings › Providers**, under **Hosted and local endpoints**, choose **Add Endpoint…**:

- **Start from**: Ollama, LM Studio, llama.cpp or vLLM fills in the name and the address that server usually has on this Mac. **Custom** is for anything else.
- **Name**: what the menus call it.
- **Base URL**: the address requests go to, usually ending in `/v1`, such as `http://localhost:11434/v1` for Ollama. The server's documentation gives it.
- **API style**: the API the server speaks: **OpenAI chat completions** (what most servers on a Mac speak), **OpenAI responses** or **Anthropic messages**. Choose the one the server's documentation names; with the wrong one, requests fail.
- **API key**: leave it blank for a new endpoint that needs no key or sign-in. A hosted server may need the key it gave you; pi² keeps it in the macOS Keychain. When you edit an endpoint without changing its base URL or API style, leaving the field empty keeps the saved key. Changing either needs the key entered again, if the endpoint has one ([below](#changing-its-address-or-api-style)).
- **Models**: **Fetch Models From Server** asks for the list at the base URL plus `/models`. It uses only the key typed in the sheet, not a saved key, and asks without credentials if the field is blank. It asks that address alone: if the server redirects pi² to another one, pi² does not follow, sends no key there and says so, so enter the address the server itself answers at. With no models selected, it ticks the models it finds, except ones you already unticked. If the server does not list a model or cannot answer the list request, type the exact ID it accepts in **Add a model by ID** and choose **Add**. That ticks the model without asking the server.

**Add Endpoint** saves it once it has a name, an address and at least one ticked model. Only the ticked models are saved. **Edit…** on its row changes any of this later, and **Remove** removes the endpoint. **Models…** on its row chooses which of its models show in the menus, as for any provider ([below](#choosing-which-models-show)).

### Changing its address or API style

A saved key belongs to the base URL and API style it was saved with, and is entered only on the Mac, in this sheet, where it is saved together with them. If an endpoint has a key and you change either in **Edit…**, enter the key for the new server, even if it takes the same key: pi² refuses to save the change with the field empty, and leaves the endpoint and its key as they were. White space around the address and slashes at its end are not a change.

- **A key already typed in the sheet**, for a new endpoint too, is cleared when you then change the address or API style, by hand or with **Start from**, and the sheet says so. It is never saved with, or sent by **Fetch Models From Server** to, an address or API style it was not typed for, so enter the key last.
- **An endpoint with no key** needs none for the change: leave the field empty.
- **The sheet cannot always tell** whether a key is saved, so it says what is needed under the key field, and pi² checks when you save. Where it already knows the key must be entered again, **Save** stays off until you enter one.
- **If the endpoint changed while the sheet was open**, the sheet and pi² go by the address and API style saved now, not those it opened with.
- **To stop using a key**, choose **Remove** on the endpoint's row, which removes its saved key too, then add the endpoint again with the field empty. An empty field in **Edit…** never removes a key. An endpoint added again without a key never uses one saved for the endpoint removed: if pi² cannot remove that key, it sends the new endpoint nothing until you save it with a key, or remove it and add it once more.
- **A key says what it was saved for.** pi² keeps the base URL and API style with the key, in the same Keychain item, and a random mark that it changes each time you add or move the endpoint, enter its key or remove it. It uses a key only where all of these match, so one saved late, as when pi² stops while saving it and starts again, is not sent for whatever endpoint has its place by then ([below](#if-an-endpoint-or-its-key-cannot-be-used)). None of this is shown, logged or sent. A key an earlier pi² saved says nothing of the kind: it keeps working for its endpoint where it is, and says so too once you enter it again.

### What pi² needs to know about each model

A server seldom says how its models should be used, so each model you tick has a section of its own in the sheet, named after it, where you tell pi²:

- **Context window, in tokens**: how much the model can read at once as your server runs it, which may be less than the model's own maximum (many servers set it when they load a model). pi² goes by it to decide when to summarise a long conversation ([compaction.md](compaction.md)). Too large, and the server refuses or cuts off long conversations; too small, and pi² summarises sooner than it needs to. Leave it blank for pi²'s default, 128,000 tokens. If you enter a value, it must be a positive whole number; the sheet explains invalid values before you save.
- **Can see pictures**: pictures you attach and screenshots from computer use are sent only to the models with this on, such as LLaVA, Llama Vision or Qwen-VL.
- **Thinks before answering**: only the models with this on, such as Qwen3 or DeepSeek-R1, offer thinking levels in the conversation's menu, and pi² asks for the level chosen in the form the API style takes.

A model with none of these set, by you or by the server when the lists were refreshed, takes a context window of 128,000 tokens, no pictures and no thinking. pi² cannot ask the server about pictures or thinking: a model with either turned on that cannot do it answers with an error or ignores it. What you set here stays as you set it when the model lists are refreshed ([below](#refreshing-the-lists)).

### On this Mac, or hosted

Every request to an endpoint is sent by pi² on the Mac, never by your iPhone.

- **`localhost` and `127.0.0.1` mean this Mac**, the one pi² runs on. A server there is reached only while it is running and pi²'s Mac is on; nothing leaves the Mac for it.
- **Another computer on your network**: use its name or address, such as `http://192.168.1.20:8080/v1`, and make sure its server listens on the network, not only on that computer (many listen only on their own computer until told otherwise). An `http://` address sends your conversations unencrypted across the network.
- **A hosted server or gateway**: use its `https://` address and a key if the service requires one. Your conversations then go to that service, under its terms and prices.

pi² sends your conversations and the endpoint's key to the base URL you saved, and follows no redirect from it (#1747). If the server answers a request with one, to another server or to another address of its own (from `http://` to `https://`, say), pi² sends nothing there, does not try again, and the conversation stops and says so, without repeating where the redirect points. Put the address the server itself answers at in **Edit…**, with the endpoint's key if it has one. This holds for all three API styles. The providers pi² has built in are not affected.

A keyless endpoint needs no stored credential. Fetching or manually refreshing its list sends no key; model requests use the placeholder `no-key` for API clients that require a key field. A server that ignores that placeholder needs no key from you.

pi² knows no price for an endpoint's models, so Usage counts their tokens without a cost, and they do not count towards the daily budget. If the server is not running or cannot be reached, a conversation using it waits and tries again for some minutes, as when the network drops ([limits.md](limits.md#when-the-network-drops)): start the server and it carries on, or stop the conversation.

### From a paired iPhone

Sign-ins, keys, endpoint setup and which models are offered are managed only on the Mac. Endpoint addresses and keys are not sent to the phone. The phone can pick from the models the Mac offers, including an endpoint's models:

- In Settings: **Default model for new agents** and **Model for new chats**.
- In an agent's settings, the orchestrator's project settings, or a project conversation's model menu: the agent's model, which its conversations follow.
- In a chat or a conversation outside a project: that conversation's model.
- In a side chat's model menu, or with **Carry on with…** while a provider makes a run wait.

The Mac sends the requests, so `localhost` still means the Mac. The phone never connects to the model server itself.

### If an endpoint or its key cannot be used

Add an endpoint through **Add Endpoint…**, which gives it an ID of its own. pi² leaves out entries in `endpoints.json` with unreadable settings or IDs it cannot use, including duplicates and the reserved `local` ID. It does not ask those entries for models or use their keys. A server saved by hand as `local` must be added as a new endpoint; it cannot answer for a model an earlier pi² ran.

If pi² says it could not save an endpoint's key, its models may still be listed, but it does not send requests with the unconfirmed key. Use **Edit…** on the Mac and save the endpoint with its key again. If a fetch in the editor needs authentication, enter the key before fetching; for a saved endpoint, **Refresh Models** can use the confirmed key already stored.

If pi² says the key it keeps for an endpoint was not saved with the endpoint as it is now, another key has taken its place, such as one an earlier pi² or a save cut short left behind, or what is kept with it is damaged (#1747). pi² sends nothing to the server, not even without a key, and once a request or refresh has found this, **Settings › Providers** says to enter the key again. Do so in **Edit…** on the Mac. If the server needs no key, remove the endpoint and add it again with the field empty.

When pi² cannot confirm that the key it keeps for an endpoint was saved for its address, as after a restore, Settings › Providers says so under the endpoint's row and in **Edit…**, where the key field no longer says that leaving it empty keeps the key (#1747). Where pi² knows a key is kept, it asks for the key again and sends the endpoint nothing until it is saved with it. Where it cannot tell whether one is kept, it only says to enter the key again if the server needs one; with none kept, the endpoint works without one, as a keyless endpoint does. The note goes once the engine takes the mark off, when the endpoint is saved with its key. A restore marks only the endpoints the data folder did not have under the same id at the same address with the same API; the others keep their key as before. It takes no mark off, reads and removes no key, and refuses a backup whose `endpoints.json` or `mcp.json` holds anything but a list or blanks, leaving the data folder as it was.

## Choosing which models show

A provider can offer dozens of models. **Models…** on its row (it shows how many are ticked, as in **Models (4 of 18)…**) lists them, and only the ticked ones appear in the model menus. Search the list by name or id, then **Select Matches** or **Deselect Matches**; **Select All** and **Deselect All** work on the whole list; **Newest Only** keeps one of each family. A hidden model that a conversation or agent already uses keeps working.

## Refreshing the lists

**Refresh Models** at the top of **Settings › Providers** checks every connected provider. The same button in a provider's **Models…** checks just that provider. The button shows when the list was last refreshed and what the refresh found. pi² also refreshes at start and once a day while it runs, for providers whose sign-in or key is stored in pi². A failure in that round is shown in the provider's **Models…** window, without an alert.

<p align="center"><img src="images/models.png" alt="Anthropic's Models window with Refresh Models and Add a Model by ID" width="400"></p>

pi² updates its own lists where it can and asks each provider which models are available. It sends the list request to the provider's own address or the endpoint you saved, using your own sign-in or key. It sends no conversations, files or other personal data. If a provider cannot be asked, such as GitHub Copilot, you can still add a model by its ID. If a provider refuses, the result shows its answer.

pi² adds models it can set up itself. It takes the name, context size, picture support and thinking levels from the provider where given, and the rest from a model it knows. If it cannot set up a listed model, **Add by ID…** opens the form with the ID filled in. Additions from the provider's list have no known price, and pi²'s own entry takes their place when it has one.

- With a subscription sign-in, new models are ticked and appear in the menus at once. With an API key or an endpoint, they arrive unticked so you can choose which to show.
- **New** marks models you have not yet seen in **Models…**. The badge stays while that window is open, including on models added during a refresh there.
- If a successful refresh no longer finds a model it added, the model leaves the menus. It stays in **Models…** marked **No longer listed by** the provider, with a **Remove** button. Like any hidden model, it keeps working for a conversation or agent already set to it as long as the provider still accepts it.

## Adding a model by its ID

Use **Add a Model by ID…** for a provider that cannot be asked or for a model it did not list. In the provider's **Models…**, type the ID the provider gives it (`gpt-6.2-sol`, say), then choose **Look Up**. To change a model a refresh added to a built-in provider, use **Remove**, then **Add a Model by ID…**. For an endpoint of your own, add models by editing the endpoint instead.

pi² takes its context size, longest answer, thinking levels, whether it sees pictures and the API it speaks from the newest model of the same family it knows (**Based on**), shows them, and lets you change any of them before **Add Model**. The model is then in every model menu, marked "added by hand", and kept until you remove it or pi²'s own list comes to have it, which then takes its place.

- **Its price is not known**, so Usage counts its tokens without a cost, and it does not count towards the daily budget.
- **If the provider does not offer the model** to your sign-in or key, a conversation that uses it stops with the provider's message, and says the model was added by hand.
- **Remove it** in the same list. A conversation still set to it stops at its next turn and asks you to choose another model.

## The model new agents start on

A new agent has no model of its own until you choose one in its settings: it shows **App default** and runs on the **Default model for new agents**, in **Settings › General**, with the thinking level chosen there. Changing that setting changes what every such agent starts its next conversation on, and any work handed to it; a conversation already started keeps its model. Left at **The model used last**, the default is the model you last picked in a conversation.

If the chosen model is switched off or its provider signed out, agents start on the model used last (else the demo model) until it is back, and Settings says so.

A model an earlier pi² ran **On this Mac** is the exception (#1736). It is no longer offered, but the choice stays where it was made. pi² does not use the model picked last, the demo model, the orchestrator's model for a side chat, or even an endpoint model with the same ID in its place. You may have chosen it so nothing would leave the Mac. This applies to the default for agents, an agent's own model, a conversation's model, the last model used in a conversation or chat, the default for new chats, a project's side chat, and scheduled runs. A run on the retired choice stops before sending anything to a model and keeps its history.

On the Mac or a paired iPhone, pi² tells you where to choose a replacement. Change only the choices you want to replace: the agent default in **Settings › General** on the Mac, the new-chat default in **Settings › Chat**, an agent's own model in its settings (or its project settings for the orchestrator), a chat or conversation's model and then **Continue**, or a side chat's model and then ask again. A project conversation's model menu changes its agent's model. A choice in a chat or a conversation outside a project also updates its respective last-used model; a side chat's new pick also becomes the last pick for side chats. [Moving from models on this Mac](local-models.md) has the steps and explains which files are left in place.

This protection is the Mac's, and only a pi² on the Mac that is up to date gives it. An older pi² there may use another model in place of such a choice, and a paired iPhone cannot tell which version its Mac runs, so the phone says what an up-to-date Mac does and that an older one may use another model. Update pi² on the Mac before relying on it, and choose a model the Mac offers before you send anything.

A model added to a built-in provider is also held when it is still saved, the provider's own catalog does not list it, and pi² cannot set it up safely from what was saved (#1751). For example, none of the provider's models may still speak its API. A run on that choice stops before sending anything and asks you to choose another model. Removing the entry in **Models…** stops it from being held. The usual fallback rules still apply to a working model whose provider is signed out, and to a model switched off where the setting goes by what is shown, such as an explicit agent default.

### If pi² cannot read the models you added

For built-in providers, pi² keeps models added by ID or by a refresh in `added-models.json` in its data folder (`~/Library/Application Support/pi2`). If pi² cannot read the file as a whole—for example, it is empty or does not contain a JSON object—it does not write to it. The file stays byte for byte as it was, even after a restart.

If a provider's saved value is not a list, pi² leaves that value alone. It can still save changes to other providers' lists. Such a save rewrites the JSON file, so formatting can change.

- The provider's own models still work. In lists pi² can read, it can still use the entries it understands.
- **Add a Model by ID…**, **Remove** and **Refresh Models**, the daily refresh among them, change nothing for that provider, and its **Models…** says why: pi² cannot read the list it saved of the models added to it.
- A model of that provider that pi² cannot find in its own list might be one you added, or might not: pi² cannot tell, so it holds it wherever it was chosen, as above, without saying it was added by hand. A conversation or side chat on it stops before anything is sent, says that pi² cannot read that list and so cannot check the model, and that nothing was sent to another model, and asks you to choose another. Nothing is sent to another model in its place, on the Mac or on a paired iPhone, until you choose another.

Don't delete the file. Quit pi² and make a copy of the file as it is, somewhere outside the data folder. Then repair the file in the data folder or restore a readable copy from a backup before starting pi² again. pi² also rereads the file before changing it, so if it is repaired while pi² is running, the next change, such as adding a model, uses the repaired list.

The orchestrator's model and thinking level are also in its project's bar, and on the project's Settings tab. Chat mode has its own default, in **Settings › Chat** ([chat.md](chat.md)).

## Without a model

Until you connect one, pi² uses a scripted demo model, which shows how things work but cannot answer.
