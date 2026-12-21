
# Moving from models on this Mac

Earlier versions of pi² could download the Strata engine and a model, prepare them and run them on the Mac, under **Settings › Providers › On this Mac**. pi² no longer does: it is a client of model servers that you run yourself, on this Mac or elsewhere, and connects to them as endpoints ([models.md](models.md#a-server-you-run)). This page says what that changes for a model you set up that way, and how to choose another.

## What changes

- **No models are downloaded, prepared, started or stopped by pi².** The **On this Mac** section is gone from Settings › Providers, and Activity and the menu bar no longer list models running on this Mac. A server you run is started and stopped by you, with its own app or commands.
- **Nothing is switched for you.** A conversation, agent, side chat or default that was set to a model on this Mac keeps that setting. pi² does not quietly send its next message to another model: the message is not answered, and you are told to choose another model. Everything said before stays in the conversation.
- **What was downloaded stays where it was** ([below](#what-was-downloaded)).

## Choosing a replacement

1. **Run a model server.** Ollama, LM Studio, llama.cpp and vLLM are common choices on a Mac; Strata, which pi² used before, has an app and a server of its own too. Install it, get a model with it and start it, by its own instructions. pi² does not do any of these for you. A hosted server, or a provider you sign in to or have a key for, works as well.
2. **Connect it.** In **Settings › Providers**, under **Hosted and local endpoints**, choose **Add Endpoint…**, give its address, API style and key if it needs one, and tick its models ([Adding one](models.md#adding-one)).
3. **Say what each model can do**: its context size in tokens, whether it can see pictures and whether it reasons ([What pi² needs to know about each model](models.md#what-pi-needs-to-know-about-each-model)). The settings you chose for the old model (its context size, pictures, requests at once, thinking level) are not carried over.
4. **Choose it wherever the old model was chosen.** In the conversation's model menu for a conversation; in the agent's settings for an agent with a model of its own, and in its project's bar or Settings tab for an orchestrator; in a side chat's model menu; **Default model for new agents** in **Settings › General**; and chat mode's default in **Settings › Chat**. Each is a choice of yours: choosing a model in one place does not change the others.

On a paired iPhone, where it offers a choice of model, the new model is offered too once the Mac has it, and choosing it there runs it from the Mac ([From a paired iPhone](models.md#from-a-paired-iphone)). The endpoint itself is added on the Mac.

## What was downloaded

What an earlier pi² downloaded and prepared (Strata's engine, the model's files, what preparing them made, and their logs) is left as it was: in the `local` folder of pi²'s data folder, `~/Library/Application Support/pi2/local`, or in the folder you chose for models in Settings at the time. They take tens of gigabytes.

pi² no longer reads, runs, updates, moves or removes these files, and does not take them into a server you connect. Whether another server can use them depends on that server. pi²'s backups never included them. What to do with them is yours to decide.

## The pages as they were

How pi² got, prepared and ran these models is in the pages as they were in pi² 0.8.19: [getting them](https://github.com/KellamA/pi2/blob/v0.8.19/docs/local-models.md) and [running them](https://github.com/KellamA/pi2/blob/v0.8.19/docs/local-models-running.md). What was found by running Strata and its model on a Mac is kept as a record in [strata.md](strata.md).
