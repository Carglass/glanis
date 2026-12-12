// A CSPRNG for crypto.getRandomValues must be installed before any key is generated.
import "react-native-get-random-values";
import { registerRootComponent } from "expo";
import App from "./src/App";

registerRootComponent(App);
