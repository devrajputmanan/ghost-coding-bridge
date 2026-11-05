import express from 'express';
import path from 'node:path';

const app = express();
const port = 3000;

app.get('/', (req, res) => {
  res.sendFile(path.resolve('tests/integration/mock_chatgpt.html'));
});

app.listen(port, () => {
  console.log(`Mock ChatGPT server running at http://localhost:${port}`);
});
