
# Models and providers

This page is for the person using pi². It says how to connect the models you already have, choose which of them show in the menus, add one pi² does not know yet, and choose the model new agents start on. Models that run on this Mac, with nothing sent anywhere, have pages of their own: [getting one](local-models.md) and [running it](local-models-running.md).

## Connecting a model

Everything here is in **Settings › Providers**, in four sections:

- **Subscriptions**: sign in with a plan you already pay for (**Sign In…**), such as Claude Pro or Max, a ChatGPT subscription, GitHub Copilot or xAI. Each provider decides whether its subscription may be used from another app; check their terms.
- **Hosted and local endpoints**: **Add Endpoint…** for any server that speaks the OpenAI or Anthropic API: Ollama, LM Studio, vLLM, llama.cpp, or a gateway you run. **Edit…** and **Remove** change it later.
- **On this Mac**: get the Strata engine and a model, and run it locally ([local-models.md](local-models.md)).
- **API keys**: **Add Key…** for any of 40 or so providers, with a search field to find one.

Keys and sign-ins are kept in the macOS Keychain, never in pi²'s files. A new installation's welcome offers the common sign-ins, and an Ollama or LM Studio server it finds running on this Mac, so you can connect one before anything else.

<p align="center"><img src="images/providers.png" alt="Settings › Providers: a local endpoint, the section for models on this Mac, and two saved API keys" width="400"></p>

Each agent can use a different model, and so can each chat.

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
