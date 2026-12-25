<!-- SPDX-License-Identifier: LicenseRef-MITNC-1.0 -->
<!-- Copyright 2026 V and Bruno LLC -->

# Cookbook: a landing page with VB Scoot

You describe a website in plain words, and a small model on your own computer fills it in. You don't write any code.

This recipe builds a page for **Tidewater Clay**, a made-up pottery studio. A 4B model did it in **3 minutes 20 seconds**.
Six short finishing touches followed. The two attempts that failed first are described below too.

![The finished page: a welcome with a pattern in teal and terracotta, three classes, what the studio makes, opening hours, and how to get in touch](../media/cookbook/scoot-final.png)

## 1. What you need

- **VB Harness**, open on your computer. [Never coded? Build your own website](../../README.md#never-coded-build-your-own-website)
  shows how to install it.
- **A model that is running.** Ours was a small one (4B) with room for 12,000 tokens, which is its short-term memory.
- **Your facts:** what you offer, when you are open, and how to reach you.

## 2. Make the project

1. On the start page, click **Make a website**.
2. Type a name without spaces: `tidewater-clay`. Leave **Website** chosen.
3. Click **Continue**. The app shows what it will do. Nothing has happened yet.
4. Click **Create project**. This takes a minute or more, because it downloads VB Scoot.

Prefer a terminal? `npm create vb-scoot@latest tidewater-clay -- --mode static` makes the same project.

## 3. Say what you want

Choose **Build** under the text box, paste this with your own facts, and send it:

```text
Please make a website for my pottery studio, Tidewater Clay. We are a small studio in Norfolk. We make pottery by hand in small batches, and we teach people to make their own. The colours should be calm and earthy: teal (#145561), terracotta and cream.

I want one page. From top to bottom it should show: a welcome with a button "Book a class", our three classes, what we make, our opening hours, and how to reach us. We do not need a form: people book by email at hello@tidewaterclay.example.

Our classes:
- Taster evening: 2 hours, perfect for beginners.
- Six-week wheel course: 2 hours a week for 6 weeks, for people who have tried it before.
- Glazing day: a full day, everyone is welcome.

What we make:
- Mugs: simple, everyday shapes for coffee and tea.
- Bowls: deep and shallow, thrown on the wheel.
- Planters: glazed in earth tones.

We are open on Saturday from 10:00 to 16:00 and on Sunday from 12:00 to 16:00. The address will follow. I have no prices, photos, logo or customer reviews yet, so please leave those out.
```

Three things make this request work:

- **It lists the parts of the page, in order.** Without the list, our model left out the opening hours.
- **It says "no form".** A form needs a place to send its messages. Without one, the build cannot finish.
- **It gives the main colour as a code.** `#145561` is an exact teal. Search the web for "colour picker" to find yours.

## 4. Wait, and answer if it asks

VB Scoot asks the model one small question after another, checks each answer and writes the code itself. In our run:

| | |
| --- | --- |
| Time | 3 minutes 20 seconds, including the wait for our answer |
| Answers accepted | 23 |
| Answers sent back for correction | 2 |
| Questions to us | 1: "Do you have a logo?" We answered "No logo yet." |
| Checks at the end | both passed |

We started this build from the command line. The app runs the same build and shows the questions on its card.

Click **Preview** to see the page. This is what we got, untouched:

![The page straight after the build: complete and tidy, but blue instead of terracotta](../media/cookbook/scoot-first-build.png)

Every fact we gave was right. Four things were not:

- There was no terracotta. The second colour was blue.
- The model added phrases we never said, such as "leave with something you made".
- The opening hours came last, after the closing banner.
- The name sat in the middle of the top bar. We wanted it on the left.

## 5. Finish it yourself

First click **Review changes**, then **Keep changes**. The app shows one command that adds the page to your project. Open a
terminal in the project's folder, paste the command and press Enter. Then type these, one at a time:

```bash
npx vbs set palette sage
npx vbs set accent "#145561"
npx vbs set header classic
npx vbs go page:home
npx vbs answer "hero, steps, split, hours, contact, cta"
```

The first two set the colours. Keep that order, because a new palette clears your own colour. The third moves the name to the
left. The last two put the parts of the page in a new order. **Name every part you want to keep:** a part you leave out is
deleted.

**To change words,** open `steps.json` (inside `src`, then `data`, then `home`) in any text editor. Change only the text between the quotation marks,
and save. We cut the class texts back to our own facts. Then build and check:

```bash
npx vbs build
npx vbs doctor
```

**To try other looks,** type `npx vbs dev` and open the address it shows. Click the scooter in the corner, then
**Try another look**. `npx vbs undo` takes a change back. The patterns stand in for photos: **+ Add a picture** puts your own there.

**Why not ask the model for these changes?** We tried. It fixed the words and the palette, but it also
deleted "What we make", which we had not asked for. We threw that build away. Nothing was lost, because a build
works on a separate copy until you keep it.

<img src="../media/cookbook/scoot-final-phone.png" alt="The finished page on a phone, in one column" width="260">

## 6. Put it online

Type `npx vbs docs publish`. It lists the steps for a free Cloudflare account, one command at a time. Read every word of your
page first, and use your real email address. We have not put this made-up studio online.

## 7. What went wrong before

- **Attempt 1** stopped early. We had used an `example.com` address, and VB Scoot refuses those as filler. Use your real one.
- **Attempt 2** did not finish. We had not said "no form", so the model added one that had nowhere to send its messages.
- **Attempt 3** is the one above, with the request you see here.

## 8. This recipe or the Astro one?

The [Astro recipe](astro-landing-page.md) builds a page for the same studio.

| | VB Scoot | Astro |
| --- | --- | --- |
| Model | 4B, 12,000 tokens | 9B, 48,000 tokens |
| Build runs | 3, plus 1 thrown away | 7 |
| Time building | 3 min 20 s for the one that worked, about 15 min in all | 5 h 15 min |
| Your part | one message, a few commands | long, exact requests with file names and measurements |
| Pictures | ready-made patterns until you add photos | drawings of a vase, a mug, a bowl and a planter |
| Best for | a good page today, without code | your own design and your own code |

The two ran on different models, so the times are not a race. The Astro page has two things this one lacks: drawings of
real pottery, and a menu at the top.
