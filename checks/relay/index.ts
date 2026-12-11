import { relayGenesis } from "../../src/chain/polkadot-genesis.ts"
import { checksFor } from "../shared/checks-for.ts"
import * as consensus from "./consensus.ts"

export default checksFor(relayGenesis, consensus)
