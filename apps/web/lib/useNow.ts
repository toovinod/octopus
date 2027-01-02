import { useEffect, useState } from "react";

// The time now, read again twice a minute, for text that counts minutes or changes once a time has passed.
export const useNow = () => {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);
	return now;
};
