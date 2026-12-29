// The look on every page: a hold that marks the document, so turning the plugin off takes the look away again.
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { pageHold } from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect } from "react";
import "./look.module.css";

export default defineFacet((_host, self) => {
	pageHold(self, CleanLookHold);
});

function CleanLookHold() {
	useLayoutEffect(() => {
		const root = document.documentElement;
		root.dataset.cleanLook = "";
		return () => {
			delete root.dataset.cleanLook;
		};
	}, []);
	return null;
}
