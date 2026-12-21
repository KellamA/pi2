
# Models and providers

This page is for the person using pi². It says how to connect the models you already have, including a model server you run yourself, choose which of them show in the menus, add one pi² does not know yet, and choose the model new agents start on.

pi² is a client of model servers: it sends requests to providers and servers, and does not download, install or run models itself. To use a model on this Mac, run a model server on it (Ollama, LM Studio and llama.cpp are common ones) and connect it as an endpoint ([below](#a-server-you-run)). If you used a model that an earlier pi² downloaded and ran under **On this Mac**, [Moving from models on this Mac](local-models.md) says what has changed and how to choose a replacement.

## Connecting a model

Everything here is in **Settings › Providers**, in three sections:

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
- **API key**: optional. Many servers on this Mac take none; a hosted one usually needs one. It is kept in the macOS Keychain. When you edit an endpoint, leaving the field empty keeps the key saved before.
- **Models**: **Fetch Models From Server** asks the server which models it has, with the address and key you gave and nothing else, and lists them. While none is ticked yet, all it found are ticked: untick the ones you do not want. For a model the server does not list, or a server that cannot be asked, type its ID in **Add a model by ID** and choose **Add**. The ID must be exactly the one the server answers to.

**Add Endpoint** saves it once it has a name, an address and at least one ticked model. Only the ticked models are saved. **Edit…** on its row changes any of this later, and **Remove** removes the endpoint. **Models…** on its row chooses which of its models show in the menus, as for any provider ([below](#choosing-which-models-show)).

### What pi² needs to know about each model

A server seldom says how its models should be used, so each model you tick has a section of its own in the sheet, named after it, where you tell pi²:

- **Context window, in tokens**: how much the model can read at once as your server runs it, which may be less than the model's own maximum (many servers set it when they load a model). pi² goes by it to decide when to summarise a long conversation ([compaction.md](compaction.md)). Too large, and the server refuses or cuts off long conversations; too small, and pi² summarises sooner than it needs to. It is optional: left blank, it shows **Default**. Anything but a whole number of tokens is refused, and the sheet says why.
- **Can see pictures**: pictures you attach and screenshots from computer use are sent only to the models with this on, such as LLaVA, Llama Vision or Qwen-VL.
- **Thinks before answering**: only the models with this on, such as Qwen3 or DeepSeek-R1, offer thinking levels in the conversation's menu, and pi² asks for the level chosen in the form the API style takes.

A model with none of these set, by you or by the server when the lists were refreshed, takes a context window of 128,000 tokens, no pictures and no thinking. pi² cannot ask the server about pictures or thinking: a model with either turned on that cannot do it answers with an error or ignores it. What you set here stays as you set it when the model lists are refreshed ([below](#refreshing-the-lists)).

### On this Mac, or hosted

Every request to an endpoint is sent by pi² on the Mac, never by your iPhone.

- **`localhost` and `127.0.0.1` mean this Mac**, the one pi² runs on. A server there is reached only while it is running and pi²'s Mac is on; nothing leaves the Mac for it.
- **Another computer on your network**: use its name or address, such as `http://192.168.1.20:8080/v1`, and make sure its server listens on the network, not only on that computer (many listen only on their own computer until told otherwise). An `http://` address sends your conversations unencrypted across the network.
- **A hosted server or gateway**: use its `https://` address and the key it gave you. Your conversations then go to that service, under its terms and prices.

pi² knows no price for an endpoint's models, so Usage counts their tokens without a cost, and they do not count towards the daily budget. If the server is not running or cannot be reached, a conversation using it waits and tries again for some minutes, as when the network drops ([limits.md](limits.md#when-the-network-drops)): start the server and it carries on, or stop the conversation.

### From a paired iPhone

Endpoints are added, changed and removed on the Mac only, and their keys never reach the phone. Where the phone offers a choice of model (a side chat's model menu, **Carry on with…** while a provider makes a run wait, and **Default model for new agents** in its Settings), it offers the models your Mac offers, an endpoint's among them. A model chosen on the phone runs exactly as one chosen on the Mac: the Mac sends the requests, so a server at `localhost` on the Mac works from the phone too, and the phone never connects to the server itself.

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

A model that ran **On this Mac** is the exception (#1736). While it is set up, it stays the default even when switched off in **Models…**. If it is no longer set up there, pi² does not put another model in its place, since you may have chosen it so that nothing leaves the Mac. An endpoint of your own never stands in for it either: none can have the id `local`, and one saved under that id by hand in `endpoints.json` is left out, never asked, and never sent its key. That holds wherever it was chosen: the default for agents, an agent's own model, the model used last in a conversation or a chat, a project's side chat, and the work of a schedule. A conversation on it stops before anything is sent, keeps what it already has, and says to choose another model. Choose one in Settings › General, in the agent's settings, in the conversation's toolbar or in the side chat's menu, then press Continue (in a side chat, ask again). A paired iPhone can choose the default for agents and the side chat's model. Nothing you chose is changed until you choose again.

A model you added by hand is held the same way when pi² can no longer set it up from what is saved of it (#1751): it is still in your added models, the provider's own list does not have it, and none of the provider's models now speaks its API. Wherever it was chosen, pi² does not put the model used last, the demo model, a later side-chat choice or any other model in its place; a conversation on it stops before anything is sent, says it was added by hand, and asks you to choose another model, as above. One you removed is passed by, and so, where they were before, are one switched off in **Models…** and one pi² can still set up whose provider is signed out.

### If pi² cannot read the models you added

pi² keeps the models added by ID, and those a refresh added, in `added-models.json` in its data folder (`~/Library/Application Support/pi2`). A copy put back from an old backup, or edited by hand, may not be one pi² can read: not JSON at all, empty, or with something other than a list where a provider's models should be. pi² then changes nothing in it. It never writes over that part, or over the whole file if it cannot read any of it, and the file stays byte for byte as it was, after a restart too.

- The provider's own models still work, and so do the models you added to any other provider whose list pi² can read. A model of that list that pi² can read is used, and anything beside it that it cannot read is kept as it is.
- **Add a Model by ID…**, **Remove** and **Refresh Models**, the daily refresh among them, change nothing for that provider, and its **Models…** says why: pi² cannot read the list it saved of the models added to it.
- A model of that provider that pi² cannot find in its own list might be one you added, or might not: pi² cannot tell, so it holds it wherever it was chosen, as above, without saying it was added by hand. A conversation or side chat on it stops before anything is sent, says that pi² cannot read that list and so cannot check the model, and that nothing was sent to another model, and asks you to choose another. Nothing is sent to another model in its place, on the Mac or on a paired iPhone, until you choose another.

Keep the file: it may still hold the models you added. To set it right, quit pi² and make a copy of the file as it is, somewhere outside the data folder. Then put back a copy pi² can read from a backup, or correct the copy in the data folder by hand, and start pi² again. pi² also reads the file again before it changes it, so a list put right while it runs is used from the next change, such as adding a model.

The orchestrator's model and thinking level are also in its project's bar, and on the project's Settings tab. Chat mode has its own default, in **Settings › Chat** ([chat.md](chat.md)).

## Without a model

Until you connect one, pi² uses a scripted demo model, which shows how things work but cannot answer.
