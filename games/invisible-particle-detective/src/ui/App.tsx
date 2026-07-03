import { ExperimentLabViewport } from "@learn-loop/core/ui";
import { game } from "../content/game";

/**
 * The whole game is now a thin consumer of the shared, reusable
 * {@link ExperimentLabViewport} from `@learn-loop/core/ui` — the dark-glow look,
 * the Tyndall beam, the live observe-and-record loop, and the readings grid all
 * live in the package. This file only supplies the validated `ExperimentGame`
 * data and a bespoke closing line; the default dark-glow theme matches the
 * original hand-built skin, so nothing the player feels has changed.
 */
export function App() {
  return (
    <ExperimentLabViewport
      game={game}
      completionMessage="You told solutions, suspensions, and colloids apart by reading the light — not by guessing."
    />
  );
}
