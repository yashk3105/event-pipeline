<p align="center">
  <a href="https://yashk3105.github.io/event-pipeline/"><picture><source media="(max-width: 600px)" srcset="./images/hero-phone.svg"><img alt="Event pipeline. Every event counted once, even when a program crashes halfway. 5 workers stopped, 3,000 events, and the counts match. Try it live." src="./images/hero.svg" width="840"></picture></a>
</p>

<p align="center">
  <a href="https://yashk3105.github.io/event-pipeline/"><strong>Try it live: stop a worker in the middle of a count</strong></a>
</p>

**Every event counted once, even when a program crashes halfway.**

For teams whose reports and bills depend on counted events. When a data job fails halfway, events go missing or count twice, and nobody notices. This pipeline, in Python and PostgreSQL, counts events that arrive twice, late or out of order. It saves each batch and its place in one step, so a crash loses nothing.

**The evidence.** In one test, 5 workers are stopped one after another during a run of 3,000 invented events. The counts match those of one worker that nobody stopped. The browser page is a simulation.

This repository holds the demo page, not the project's own code.

This is my personal project. It isn't connected to, sponsored by or endorsed by any employer, past or present.
