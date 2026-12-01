// A CSPRNG for crypto.getRandomValues must be installed before any key is generated (ADR-0005 §1).
import "react-native-get-random-values";
import { registerRootComponent } from "expo";
import App from "./src/App";

registerRootComponent(App);
