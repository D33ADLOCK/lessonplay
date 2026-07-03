import { ExperimentLabViewport } from "@learn-loop/core/ui";
import { game } from "../content/game";

/**
 * A thin consumer of the shared {@link ExperimentLabViewport}. The validated
 * reactivity-series `ExperimentGame` is passed straight in.
 *
 * NOTE: this game uses the **binary** dip tool (combine a metal with a salt
 * solution). The live operand-picker in the viewport — letting the player choose
 * which solution to dip into — is the follow-up UI slice (issue #96 stories
 * 16–18); until it lands, the content is proven by the committed content-gate
 * test rather than by live play here.
 */
export function App() {
  return (
    <ExperimentLabViewport
      game={game}
      completionMessage="You ranked the metals by watching which ones pushed others out of solution — the reactivity series, discovered by doing."
    />
  );
}
