// Node's default test discovery includes every file in test/. Guard before any
// live imports run: subprocess tests and ordinary imports cannot consume credits.
export function requireLiveOptIn(flag){
  if(process.env.NODE_TEST_CONTEXT||!process.argv.includes(flag)){
    console.log(`Live check skipped; invoke explicitly with ${flag}`);
    process.exit(0);
  }
}
