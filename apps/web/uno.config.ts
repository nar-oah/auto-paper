import { defineConfig, presetWind3 } from 'unocss';
import extractorSvelte from '@unocss/extractor-svelte';

export default defineConfig({
	presets: [presetWind3()],
	extractors: [extractorSvelte()]
});
