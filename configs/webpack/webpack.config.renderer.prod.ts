/**
 * Build config for electron renderer process
 */

import autoprefixer from 'autoprefixer'
import CssMinimizerPlugin from 'css-minimizer-webpack-plugin'
import HtmlWebpackPlugin from 'html-webpack-plugin'
import MiniCssExtractPlugin from 'mini-css-extract-plugin'
import MonacoEditorWebpackPlugin from 'monaco-editor-webpack-plugin'
import { join } from 'path'
import tailwindcss from 'tailwindcss'
import TerserPlugin from 'terser-webpack-plugin'
import webpack from 'webpack'
import { BundleAnalyzerPlugin } from 'webpack-bundle-analyzer'
import { merge } from 'webpack-merge'

import checkNodeEnv from '../../scripts/check-node-env'
import deleteSourceMaps from '../../scripts/delete-source-maps'
import { getAppInfoDefines } from './webpack.app-info'
import baseConfig from './webpack.config.base'
import webpackPaths from './webpack.paths'

checkNodeEnv('production')
deleteSourceMaps()

const configuration: webpack.Configuration = {
  devtool: 'source-map',

  mode: 'production',

  target: ['web', 'electron-renderer'],

  entry: {
    renderer: join(webpackPaths.srcPath, 'main.tsx'),
    'hmi-preview-worker': join(webpackPaths.srcPath, 'middleware/adapters/editor/hmi-preview.worker.ts'),
  },

  output: {
    path: webpackPaths.distRendererPath,
    publicPath: './',
    filename: '[name].js',
    library: {
      type: 'umd',
    },
  },

  module: {
    rules: [
      {
        test: /\.s?(a|c)ss$/,
        use: [
          MiniCssExtractPlugin.loader,
          {
            loader: 'css-loader',
            options: {
              modules: true,
              sourceMap: true,
              importLoaders: 1,
            },
          },
          'sass-loader',
        ],
        include: /\.module\.s?(c|a)ss$/,
      },
      {
        test: /\.s?(a|c)ss$/,
        use: [
          MiniCssExtractPlugin.loader,
          'css-loader',
          'sass-loader',
          {
            loader: 'postcss-loader',
            options: {
              postcssOptions: {
                plugins: [tailwindcss, autoprefixer],
              },
            },
          },
        ],
        exclude: /\.module\.s?(c|a)ss$/,
      },
      // Fonts
      {
        test: /\.(woff|woff2|eot|ttf|otf)$/i,
        type: 'asset/resource',
      },
      // Static JS assets — used by the STruC++ LSP worker.  The
      // strucpp browser-server bundle is a pre-built IIFE that
      // webpack must NOT re-bundle (it already self-contains the
      // compiler).  Importing it with `?url` returns the emitted
      // asset's URL so `new Worker(url)` spawns it directly.
      {
        resourceQuery: /^\?url$/,
        type: 'asset/resource',
      },
      // Images
      {
        test: /\.(png|jpg|jpeg|gif)$/i,
        type: 'asset/resource',
      },
      // SVG
      {
        test: /\.svg$/,
        use: [
          {
            loader: '@svgr/webpack',
            options: {
              prettier: false,
              svgo: false,
              svgoConfig: {
                plugins: [{ removeViewBox: false }],
              },
              titleProp: true,
              ref: true,
            },
          },
          'file-loader',
        ],
      },
    ],
  },

  optimization: {
    minimize: true,
    minimizer: [new TerserPlugin(), new CssMinimizerPlugin()],
  },

  resolve: {
    alias: {
      // The package's `./browser` export has an `import` condition only, which this CommonJS build does not match.
      'just-bash/browser$': join(webpackPaths.rootPath, 'node_modules/just-bash/dist/bundle/browser.js'),
    },
  },

  plugins: [
    // Node modules the shell's browser bundle imports for commands the agent shell does not offer (gzip, ...).
    new webpack.NormalModuleReplacementPlugin(
      /^node:(zlib|module|async_hooks|dns)$/,
      join(webpackPaths.rootPath, 'configs/webpack/empty-module.js'),
    ),
    /**
     * Create global constants which can be configured at compile time.
     *
     * Useful for allowing different behaviour between development builds and
     * release builds
     *
     * NODE_ENV should be production so that modules do not perform certain
     * development checks
     */
    new webpack.EnvironmentPlugin({
      NODE_ENV: 'production',
      DEBUG_PROD: false,
      // Optional override for the VPP catalog backend host.  Shipped
      // CI release builds leave this unset → empty string at build
      // time → the adapter's hardcoded production default
      // (`https://api.autonomylogic.com`) wins.  Local/staging
      // builds can prepend `VPP_CATALOG_URL=...` to override.
      VPP_CATALOG_URL: '',
      // Same for the Edge WEB app host (the `/buy` license page) — a different
      // origin from the API above.  Unset in release builds → `system-adapter.ts`
      // falls back to https://edge.autonomylogic.com.
      OPENPLC_EDGE_WEB_URL: '',
      OPENPLC_E2E_DEBUG_SEAM: '',
    }),

    new MiniCssExtractPlugin({
      filename: 'style.css',
    }),

    new BundleAnalyzerPlugin({
      analyzerMode: process.env.ANALYZE === 'true' ? 'server' : 'disabled',
      analyzerPort: 8889,
    }),
    new HtmlWebpackPlugin({
      filename: 'index.html',
      template: join(webpackPaths.srcPath, 'index.ejs'),
      chunks: ['renderer'],
      minify: {
        collapseWhitespace: true,
        removeAttributeQuotes: true,
        removeComments: true,
      },
      isBrowser: false,
      isDevelopment: false,
    }),

    new webpack.DefinePlugin({
      'process.type': '"renderer"',
      ...getAppInfoDefines(),
    }),

    new MonacoEditorWebpackPlugin({
      // `python` covers the Python POU editor; `json` covers the
      // Library Project's manifest tab (`library.json`).  Without
      // `json` here, opening the manifest tab spawns a worker with
      // no asset registered, which surfaces as an unhandled Worker
      // `error` event in the renderer console.
      languages: ['python', 'json'],
    }),
  ],
}

export default merge(baseConfig, configuration)
