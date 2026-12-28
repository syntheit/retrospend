// Keeps the nine groups of the recovery key as the screen reader hears them
// ("Group 5, A B C D E F"), and gives back the two the app asks for.
const named = (number) =>
  output.words.protection.recoveryKey.group.replace('.*', number);
if (STEP === 'start') {
  output.groups = [];
  output.group = named(1);
} else if (STEP === 'keep') {
  output.groups.push(maestro.copiedText.replace(/^.*,/, '').replace(/\s/g, ''));
  output.group = named(output.groups.length + 1);
} else {
  const asked = maestro.copiedText.match(/\d+/g).map(Number);
  output.first = named(asked[0]);
  output.second = named(asked[1]);
  output.firstGroup = output.groups[asked[0] - 1];
  output.secondGroup = output.groups[asked[1] - 1];
}
